import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, FlaskConical, FolderOpen, Globe, Loader2, Pencil, Plus, Server, Users } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { listenLiveFrames } from "@/lib/live-events";
import { mcpServersForBot, mcpServersOfBot, mcpSwitch, updateMcpServers } from "@/lib/mcp-servers";
import { api, useStore, type Bot } from "@/state/store";
import { OrgSkillsCard } from "./bot-settings/OrgSkillsCard";
import { canUseOnAllBots, onAllBots, SkillReviewDialog, skillSwitchOn, useManagedSkills, useSkillImport, type ManagedSkill } from "./bot-settings/SkillsSection";
import { BotSwitch, buttonCls, Card, ItemRow, LinkRow, NoteRow, RowIcon, rowCls, SwitchRow, TextRow, TrashButton } from "./bot-panel/rows";
import { TooltipIconButton } from "./TooltipIconButton";
import { McpServerEditor, type McpServerSubmission } from "./McpServerEditor";
import { connectedLabel, type ProbeResult } from "./McpServersPanel";
import { mcpProbeFailureReason } from "./McpServerHostedCards";
import { isRemoteMcpListing, type McpServerListing } from "./mcp-draft";

function errorText(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

export function BotOverviewMcpPage({ bot }: { bot: Bot }) {
  const { state, dispatch } = useStore();
  const team = Boolean(state.config?.team);
  const policy = state.config?.managedPolicy;
  const restricted = Boolean(policy && !policy.mcp.allowCustom);
  const engine = state.instances?.find((candidate) => candidate.instanceId === bot.modelSelection.instanceId);
  const mcpUnsupported = Boolean(engine && (engine.capabilities?.customMcp === false || engine.driverKind === "freehandAgent"));

  const [allServers, setAllServers] = useState<McpServerListing[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [addScope, setAddScope] = useState<"bot" | "shared">("bot");
  const [probe, setProbe] = useState<Record<string, ProbeResult>>({});
  const mounted = useRef(true);
  const loadGen = useRef(0);
  const botGenRef = useRef(0);
  const isCurrentBot = (gen: number) => mounted.current && gen === botGenRef.current;

  const applyServers = useCallback((next: McpServerListing[] | undefined) => {
    const list = next ?? [];
    setAllServers(list);
    updateMcpServers(list);
    return list;
  }, []);

  const load = useCallback(async () => {
    const gen = ++loadGen.current;
    const activeBotGen = botGenRef.current;
    setError(null);
    try {
      const result = (await api("/api/mcp/servers")) as { servers?: McpServerListing[] };
      if (mounted.current && gen === loadGen.current && activeBotGen === botGenRef.current) applyServers(result.servers);
    } catch (cause) {
      if (mounted.current && gen === loadGen.current && activeBotGen === botGenRef.current) setError(errorText(cause, t("botAccess.mcpRefreshError")));
    } finally {
      if (mounted.current && gen === loadGen.current && activeBotGen === botGenRef.current) setLoading(false);
    }
  }, [applyServers]);

  useEffect(() => {
    mounted.current = true;
    botGenRef.current += 1;
    setLoading(true);
    setBusy(null);
    setError(null);
    setEditing(null);
    setProbe({});
    void load();
    const unsub = listenLiveFrames({
      onFrame: (frame) => { if (frame.kind === "mcp.changed") void load(); },
      onMissedFrames: () => { void load(); },
    });
    return () => {
      mounted.current = false;
      botGenRef.current += 1;
      loadGen.current += 1;
      unsub();
    };
  }, [bot.id, load]);

  const servers = allServers ? mcpServersOfBot(allServers, bot.id) : [];
  const mountedNames = new Set(mcpServersForBot(servers, bot.mcpServers, bot.id).map((server) => server.name));

  const patchBotMcp = (mcpServers: string[] | null, targetBotId = bot.id) => {
    dispatch?.({ type: "updateBot", botId: targetBotId, patch: { mcpServers } });
  };

  const toggleForBot = async (server: McpServerListing) => {
    if (bot.busy || busy !== null) return;
    const gen = botGenRef.current;
    const targetBotId = bot.id;
    const initialMcpServers = bot.mcpServers;
    setError(null);
    if (server.bot === targetBotId && !server.enabled) {
      setBusy(`toggle:${server.name}`);
      try {
        const res = (await api(`/api/mcp/servers/${encodeURIComponent(server.name)}`, {
          method: "PATCH",
          body: JSON.stringify({ enabled: true }),
        })) as { servers?: McpServerListing[] };
        if (!isCurrentBot(gen)) return;
        applyServers(res.servers);
        if (initialMcpServers != null && !initialMcpServers.includes(server.name)) {
          patchBotMcp([...initialMcpServers, server.name], targetBotId);
        }
      } catch (cause) {
        if (isCurrentBot(gen)) setError(errorText(cause, t("botAccess.mcpRefreshError")));
      } finally {
        if (isCurrentBot(gen)) setBusy(null);
      }
      return;
    }
    if (!server.enabled) return;
    patchBotMcp(mcpSwitch(servers, initialMcpServers, server.name), targetBotId);
  };

  const testServer = async (name: string): Promise<ProbeResult> => {
    const gen = botGenRef.current;
    setBusy(`test:${name}`);
    setError(null);
    setProbe((prev) => { const next = { ...prev }; delete next[name]; return next; });
    let result: ProbeResult;
    try {
      result = (await api(`/api/mcp/servers/${encodeURIComponent(name)}/test`, { method: "POST" })) as ProbeResult;
    } catch (cause) {
      result = { ok: false, error: errorText(cause, String(cause)), reason: "unreachable" };
    }
    if (isCurrentBot(gen)) {
      setProbe((prev) => ({ ...prev, [name]: result }));
      setBusy(null);
    }
    return result;
  };

  const submitAdd = async (items: McpServerSubmission[]) => {
    const gen = botGenRef.current;
    const targetBotId = bot.id;
    const initialMcpServers = bot.mcpServers;
    setBusy("save");
    setError(null);
    const added: string[] = [];
    try {
      for (const item of items) {
        const scopedBody = addScope === "bot" ? { ...item.body, bot: targetBotId } : item.body;
        const body = item.ownKey
          ? { ...scopedBody, headers: Object.fromEntries(Object.keys((scopedBody.headers ?? {}) as Record<string, unknown>).map((key) => [key, ""])) }
          : scopedBody;
        const res = (await api("/api/mcp/servers", { method: "POST", body: JSON.stringify({ name: item.name, ...body }) })) as { servers?: McpServerListing[] };
        if (isCurrentBot(gen)) applyServers(res.servers);
        if (item.forTeam) {
          await api("/api/team/connection-scopes", { method: "PUT", body: JSON.stringify({ kind: "mcp", id: item.name, scope: "team" }) });
        }
        if (item.ownKey) {
          await api("/api/team/connection-scopes", { method: "PUT", body: JSON.stringify({ kind: "mcp", id: item.name, scope: "person" }) });
          await api(`/api/team/my-connections/mcp/${encodeURIComponent(item.name)}/key`, { method: "PUT", body: JSON.stringify({ value: item.ownKey, url: body.url }) });
        }
        added.push(item.name);
      }
      if (isCurrentBot(gen) && added.length) setEditing(null);
    } catch (cause) {
      if (isCurrentBot(gen)) setError(errorText(cause, String(cause)));
    } finally {
      if (isCurrentBot(gen)) setBusy(null);
    }
    if (!isCurrentBot(gen)) return;

    let nextBotList = initialMcpServers != null ? [...initialMcpServers] : null;
    for (const name of added) {
      if (!isCurrentBot(gen)) return;
      const tested = await testServer(name);
      if (!isCurrentBot(gen)) return;
      if (tested.ok) {
        try {
          const enabled = (await api(`/api/mcp/servers/${encodeURIComponent(name)}`, {
            method: "PATCH",
            body: JSON.stringify({ enabled: true }),
          })) as { servers?: McpServerListing[] };
          if (!isCurrentBot(gen)) return;
          applyServers(enabled.servers);
          if (nextBotList != null && !nextBotList.includes(name)) {
            nextBotList = [...nextBotList, name];
          }
        } catch (cause) {
          if (isCurrentBot(gen)) setError(errorText(cause, String(cause)));
        }
      }
    }
    if (isCurrentBot(gen) && nextBotList != null && initialMcpServers != null && nextBotList.length !== initialMcpServers.length) {
      patchBotMcp(nextBotList, targetBotId);
    }
  };

  const submitEdit = async ([item]: McpServerSubmission[]) => {
    const existing = allServers?.find((server) => server.name === editing);
    if (!item || !existing) return;
    const gen = botGenRef.current;
    setBusy("save");
    setError(null);
    try {
      const res = (await api(`/api/mcp/servers/${encodeURIComponent(item.name)}`, {
        method: "PUT",
        body: JSON.stringify({ ...item.body, enabled: existing.enabled }),
      })) as { servers?: McpServerListing[] };
      if (!isCurrentBot(gen)) return;
      applyServers(res.servers);
      setEditing(null);
    } catch (cause) {
      if (isCurrentBot(gen)) {
        setError(errorText(cause, String(cause)));
        setBusy(null);
      }
      return;
    }
    if (!isCurrentBot(gen)) return;
    setBusy(null);
    if (!existing.runsOn) await testServer(item.name);
  };

  const uninstallServer = async (server: McpServerListing) => {
    if (busy !== null || server.managedBy) return;
    const gen = botGenRef.current;
    const targetBotId = bot.id;
    const initialMcpServers = bot.mcpServers;
    const isOwn = server.bot === targetBotId;
    const confirmText = isOwn
      ? t("botOverview.mcp.uninstallConfirm", { name: server.name, bot: bot.name })
      : t("mcp.removeConfirm", { name: server.name });
    if (!window.confirm(confirmText)) return;
    setBusy(`delete:${server.name}`);
    setError(null);
    try {
      const res = (await api(`/api/mcp/servers/${encodeURIComponent(server.name)}`, { method: "DELETE" })) as { servers?: McpServerListing[] };
      if (!isCurrentBot(gen)) return;
      applyServers(res.servers);
      if (editing === server.name) setEditing(null);
      if (initialMcpServers?.includes(server.name)) {
        patchBotMcp(initialMcpServers.filter((name) => name !== server.name), targetBotId);
      }
    } catch (cause) {
      if (isCurrentBot(gen)) setError(errorText(cause, String(cause)));
    } finally {
      if (isCurrentBot(gen)) setBusy(null);
    }
  };

  const editingServer = editing && editing !== "new" ? allServers?.find((server) => server.name === editing) : undefined;
  const openGlobal = () => dispatch?.({ type: "showSkills", botId: bot.id, tab: "mcp-tools" });

  return (
    <div className="space-y-3" data-bot-extension="mcp">
      {mcpUnsupported && (
        <Card>
          <NoteRow tone="warn">{t("botOverview.mcp.unsupportedEngine", { engine: engine?.displayName ?? bot.modelSelection.instanceId })}</NoteRow>
        </Card>
      )}
      <Card>
        {loading ? (
          <NoteRow>{t("mcp.loading")}</NoteRow>
        ) : servers.length === 0 ? (
          <NoteRow>{t("botAccess.mcpEmpty")}</NoteRow>
        ) : servers.map((server) => {
          const isOwn = server.bot === bot.id;
          const result = probe[server.name];
          const endpoint = isRemoteMcpListing(server) ? server.url : [server.command, ...server.args].join(" ");
          const statusHint = !server.enabled
            ? (isOwn ? t("mcp.badge.off") : t("botAccess.mcpDisabled"))
            : server.offFor?.includes(bot.id)
              ? t("mcp.offFor", { bots: bot.name })
              : endpoint;
          return (
            <div key={server.name} data-panel-row={`mcp:${server.name}`} className="px-3.5 py-2.5">
              <div className="flex items-center gap-2.5">
                <RowIcon icon={isRemoteMcpListing(server) ? Globe : Server} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-mono text-[13px] font-medium text-ink">{server.name}</span>
                    <span className="rounded bg-ink/[0.06] px-1.5 py-px text-[11px] font-normal text-ink-secondary">
                      {t(isOwn ? "botOverview.mcp.botOnly" : "botOverview.mcp.shared")}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-[12px] text-ink-secondary" title={statusHint}>{statusHint}</div>
                </div>
                <TooltipIconButton
                  data-panel-action={`test-mcp:${server.name}`}
                  aria-label={`${t("mcp.test")} ${server.name}`}
                  tooltip={t("mcp.test")}
                  disabled={busy !== null}
                  onClick={() => void testServer(server.name)}
                  className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-tertiary hover:bg-ink/[0.05] hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy === `test:${server.name}` ? <Loader2 size={13} className="animate-spin" /> : <FlaskConical size={14} />}
                </TooltipIconButton>
                <TooltipIconButton
                  data-panel-action={`edit-mcp:${server.name}`}
                  aria-label={t("mcp.editAria", { name: server.name })}
                  tooltip={t("mcp.editAria", { name: server.name })}
                  disabled={busy !== null}
                  onClick={() => setEditing(server.name)}
                  className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-tertiary hover:bg-ink/[0.05] hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Pencil size={13} />
                </TooltipIconButton>
                {!server.managedBy && (
                  <TrashButton
                    data-panel-action={`remove-mcp:${server.name}`}
                    label={isOwn ? t("botOverview.mcp.uninstall", { name: server.name }) : t("mcp.removeAria", { name: server.name })}
                    disabled={busy !== null}
                    onClick={() => void uninstallServer(server)}
                  />
                )}
                <BotSwitch
                  color={bot.color}
                  checked={mountedNames.has(server.name)}
                  aria-label={t("botAccess.mcpAllow", { name: server.name })}
                  disabled={(!server.enabled && !isOwn) || Boolean(bot.busy) || busy !== null}
                  onClick={() => void toggleForBot(server)}
                  className="disabled:cursor-not-allowed"
                />
              </div>
              {result && (
                <div role="status" className={cn("mt-2 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px]", result.ok ? "bg-success/10 text-success" : "bg-danger/10 text-danger")}>
                  {result.ok ? <><CheckCircle2 size={13} className="shrink-0" /> {connectedLabel(result)}</> : mcpProbeFailureReason(server, result)}
                </div>
              )}
            </div>
          );
        })}
        {error && <NoteRow tone="warn">{error}</NoteRow>}
        {bot.busy && <NoteRow>{t("botAccess.nextTurn")}</NoteRow>}
      </Card>

      {(editing === "new" || editingServer) && (
        <div className="space-y-2">
          {editing === "new" && (
            <div role="radiogroup" aria-label={t("botOverview.mcp.addForBot")} className="inline-flex rounded-lg bg-inset p-0.5 text-[12px]">
              <button
                type="button"
                role="radio"
                aria-checked={addScope === "bot"}
                onClick={() => setAddScope("bot")}
                className={cn("rounded-md px-2.5 py-1 font-medium transition-colors", addScope === "bot" ? "bg-card text-ink shadow-xs" : "text-ink-secondary hover:text-ink")}
              >
                {t("botOverview.mcp.scopeBot", { name: bot.name })}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={addScope === "shared"}
                onClick={() => setAddScope("shared")}
                className={cn("rounded-md px-2.5 py-1 font-medium transition-colors", addScope === "shared" ? "bg-card text-ink shadow-xs" : "text-ink-secondary hover:text-ink")}
              >
                {t("botOverview.mcp.scopeShared")}
              </button>
            </div>
          )}
          <McpServerEditor
            key={editing}
            server={editingServer}
            taken={(allServers ?? []).map((server) => server.name)}
            team={team}
            busy={busy !== null}
            onCancel={() => setEditing(null)}
            onSubmit={(items) => void (editing === "new" ? submitAdd(items) : submitEdit(items))}
          />
        </div>
      )}

      <Card>
        {!editing && (
          <div className={rowCls}>
            <button
              type="button"
              data-panel-action="add-mcp"
              disabled={busy !== null || (restricted && !policy?.mcp.allowlist.length)}
              onClick={() => { setAddScope("bot"); setEditing("new"); }}
              className={buttonCls}
            >
              <Plus size={14} aria-hidden="true" />
              {t("botOverview.mcp.addForBot")}
            </button>
            {bot.mcpServers != null && servers.length > 0 && (
              <button
                type="button"
                disabled={Boolean(bot.busy) || busy !== null}
                onClick={() => patchBotMcp(null)}
                className="text-[12px] text-ink-secondary hover:text-ink disabled:opacity-50"
              >
                {t("botAccess.mcpUseAll")}
              </button>
            )}
          </div>
        )}
        <LinkRow data-panel-link="manage-all-mcp" onClick={openGlobal}>{t("botOverview.mcp.manageAll")}</LinkRow>
      </Card>
    </div>
  );
}

export function BotOverviewSkillsPage({ bot }: { bot: Bot }) {
  const { dispatch } = useStore();
  const skills = useManagedSkills(bot);
  const { source, setSource, importing, imported, submit, canPick } = useSkillImport(bot.id, skills, t("botPanel.skills.importFailed"));
  const own = skills.skills.filter((skill) => skill.origin !== "project");
  const project = skills.skills.filter((skill) => skill.origin === "project");
  const botGenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    botGenRef.current += 1;
    skills.setWorking("");
    skills.setError("");
    return () => {
      mountedRef.current = false;
      botGenRef.current += 1;
    };
  }, [bot.id]);

  const remove = async (skill: ManagedSkill) => {
    if (skills.working) return;
    const gen = botGenRef.current;
    const targetBotId = bot.id;
    const stale = skill.origin === "imported" && skill.sourceGone === true;
    const confirmKey = skill.origin === "imported"
      ? (stale ? "skills.imported.removeStaleConfirm" : "skills.imported.removeConfirm")
      : skill.origin === "library"
        ? "skills.unassignConfirm"
        : skill.allBots
          ? "skills.allBots.removeConfirm"
          : "botPanel.skills.removeConfirm";
    if (!window.confirm(t(confirmKey, { name: skill.name }))) return;
    skills.setWorking(skill.name);
    skills.setError("");
    try {
      const suffix = stale ? "?scope=all-bots" : skill.allBots ? "/all-bots" : "";
      await api(`/api/bots/${targetBotId}/skills/${encodeURIComponent(skill.name)}${suffix}`, { method: "DELETE" });
      if (!mountedRef.current || gen !== botGenRef.current) return;
      await skills.refresh(() => !mountedRef.current || gen !== botGenRef.current);
    } catch (cause) {
      if (mountedRef.current && gen === botGenRef.current) {
        skills.setError(errorText(cause, t("botPanel.skills.removeFailed")));
      }
    } finally {
      if (mountedRef.current && gen === botGenRef.current) {
        skills.setWorking("");
      }
    }
  };

  const browse = () => dispatch?.({ type: "showSkills", botId: bot.id, tab: "skills" });

  return (
    <div className="space-y-3" data-bot-extension="skills">
      <Card>
        {skills.loading ? (
          <NoteRow>{t("skills.loading")}</NoteRow>
        ) : own.length === 0 ? (
          <NoteRow>{t("botSettings.simple.noSkills")}</NoteRow>
        ) : own.map((skill) => (
          <SwitchRow
            key={skill.name}
            data-panel-row={`skill:${skill.name}`}
            title={onAllBots(skill) ? <>{skill.name}<span data-panel-tag="all-bots" title={t("skills.allBots.tagHint")} className="ml-1.5 rounded bg-ink/[0.06] px-1.5 py-px align-[1px] text-[11px] font-normal text-ink-secondary">{t("skills.allBots.tag")}</span></> : skill.name}
            hint={skill.description || skill.source}
            label={t("botSettings.simple.skillToggle", { name: skill.name })}
            color={bot.color}
            checked={skillSwitchOn(skill)}
            disabled={Boolean(skills.working)}
            onChange={() => void skills.toggle(skill)}
            extra={skill.origin === "native" ? undefined : <>
              {canUseOnAllBots(skill) && (
                <TooltipIconButton
                  data-panel-action={`all-bots-skill:${skill.name}`}
                  aria-label={t("skills.allBots.useName", { name: skill.name })}
                  tooltip={t("skills.allBots.use")}
                  disabled={Boolean(skills.working)}
                  onClick={() => void skills.putOnAllBots(skill)}
                  className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-tertiary hover:bg-ink/[0.05] hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Users size={15} />
                </TooltipIconButton>
              )}
              <TrashButton
                data-panel-action={`remove-skill:${skill.name}`}
                label={t("botPanel.skills.remove", { name: skill.name })}
                disabled={Boolean(skills.working)}
                onClick={() => void remove(skill)}
              />
            </>}
          />
        ))}
        {skills.note && <NoteRow>{skills.note}</NoteRow>}
        {skills.error && !skills.reviewing && <NoteRow tone="warn">{skills.error}</NoteRow>}
      </Card>
      {project.length > 0 && (
        <Card label={t("botPanel.skills.project")} anchor="project-skills">
          {project.map((skill) => (
            <ItemRow key={skill.name} data-panel-row={`project-skill:${skill.name}`} title={skill.name} hint={skill.description || skill.source} />
          ))}
        </Card>
      )}
      <OrgSkillsCard bot={bot} onAdded={() => void skills.refresh()} />
      <Card>
        <TextRow
          data-panel-form="skill-import"
          value={source}
          placeholder={t("botPanel.skills.importPlaceholder")}
          label={t("skills.import.label")}
          action={t(importing === "url" ? "skills.import.importing" : "common.add")}
          disabled={Boolean(importing)}
          onChange={setSource}
          onSubmit={() => void submit("url")}
        />
        {canPick && (
          <LinkRow data-panel-link="choose-skill-folder" icon={FolderOpen} disabled={Boolean(importing)} onClick={() => void submit("folder")}>
            {t(importing === "folder" ? "skills.import.importing" : "templateImport.chooseFolder")}
          </LinkRow>
        )}
        {imported?.map((line) => <NoteRow key={line}>{line}</NoteRow>)}
        <LinkRow data-panel-link="browse-skills" onClick={browse}>{t("skillsFinder.openManager")}</LinkRow>
      </Card>
      {skills.reviewing && (
        <SkillReviewDialog
          skill={skills.reviewing.skill}
          text={skills.reviewing.text}
          error={skills.error}
          working={skills.working === skills.reviewing.skill.name}
          onCancel={() => skills.setReviewing(null)}
          onEnable={() => void skills.enableReviewed()}
        />
      )}
    </div>
  );
}
