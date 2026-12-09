import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Plus } from "lucide-react";
import { expect, it } from "vitest";
import { Card, LabelAction, LinkRow, NavRow, PageHeader, ShowMoreRow, buttonCls, headerIconButtonCls, panelActionCls } from "./rows";

const classes = (html: string, tag: string) => [...html.matchAll(new RegExp(`<${tag}[^>]*? class="([^"]*)"`, "g"))][0]?.[1].split(" ") ?? [];

it("keeps room for the title on a phone and gives a long value the room the title leaves", () => {
  const html = renderToStaticMarkup(createElement(NavRow, { title: "Apps it can use", value: "google-calendar, gmail, notion, slack, linear, github", onClick: () => {} }));
  expect(classes(html, "div")).toEqual(expect.arrayContaining(["min-w-[30%]", "flex-1"]));
  expect(classes(html, "span")).toContain("max-w-[65%]");
  expect(classes(html, "span")).toContain("min-w-0");
  expect(classes(html, "span")).not.toContain("shrink-0");
  expect(html).toContain("text-start");
  expect(html).not.toContain("text-left");
});

it("puts the ellipsis on the value text itself, so it also shows in Firefox, and shows a cut-off value in full on hover", () => {
  const html = renderToStaticMarkup(createElement(NavRow, { title: "Apps it can use", value: "google-calendar, gmail, notion, slack, linear, github", onClick: () => {} }));
  expect(html).toMatch(/<span class="truncate" title="google-calendar, gmail, notion, slack, linear, github">google-calendar, gmail, notion, slack, linear, github<\/span>/);
});

it("uses scale radii and logical directional classes across panel row primitives", () => {
  expect(buttonCls).toContain("rounded-lg");
  expect(buttonCls).not.toContain("rounded-[8px]");
  expect(panelActionCls).toContain("rounded-lg");
  expect(panelActionCls).toContain("motion-reduce:transition-none");

  const cardHtml = renderToStaticMarkup(
    createElement(Card, {
      label: "General",
      action: createElement(LabelAction, { onClick: () => {}, children: "All" }),
      children: createElement("div", null, "Body"),
    }),
  );
  expect(cardHtml).toContain("rounded-xl");
  expect(cardHtml).toContain("max-md:rounded-2xl");
  expect(cardHtml).toContain("rounded-md");
  expect(cardHtml).not.toMatch(/rounded-\[(6|8|12|16)px\]/);

  const defaultLinkHtml = renderToStaticMarkup(createElement(LinkRow, { onClick: () => {}, children: "Open" }));
  expect(defaultLinkHtml).toContain("text-start");
  expect(defaultLinkHtml).toContain("rtl:-scale-x-100");

  const customIconLinkHtml = renderToStaticMarkup(createElement(LinkRow, { onClick: () => {}, icon: Plus, children: "Add" }));
  expect(customIconLinkHtml).toContain("text-start");
  expect(customIconLinkHtml).not.toContain("rtl:-scale-x-100");

  const headerHtml = renderToStaticMarkup(createElement(PageHeader, { back: "Back", title: "Details", onBack: () => {} }));
  expect(headerHtml).toContain("rounded-lg");
  expect(headerHtml).toContain("ps-0.5 pe-2");
  expect(headerHtml).not.toContain("rounded-[8px]");
  expect(headerHtml).not.toContain("pl-0.5");
  expect(headerHtml).not.toContain("pr-2");

});

it("slides the Show more arrow toward the next page on hover and keyboard focus, mirrored in right-to-left", () => {
  const html = renderToStaticMarkup(createElement(ShowMoreRow, { onClick: () => {} }));
  expect(classes(html, "button")).toContain("group");
  const arrow = classes(html, "svg");
  for (const c of ["group-hover:translate-x-0.5", "group-focus-visible:translate-x-0.5", "rtl:group-hover:-translate-x-0.5", "rtl:group-focus-visible:-translate-x-0.5", "motion-reduce:transition-none"]) {
    expect(arrow).toContain(c);
  }
});

it("draws the page header's title tight and its back button as one of the header's icon buttons, pressed fill and touch size included", () => {
  const html = renderToStaticMarkup(createElement(PageHeader, { back: "Activity", title: "Bot settings", onBack: () => {} }));
  expect(classes(html, "h3")).toEqual(expect.arrayContaining(["text-[17px]", "tracking-[-0.01em]"]));
  expect(classes(html, "button")).toEqual(expect.arrayContaining(["-ms-1.5", "text-ink", "active:bg-ink/[0.08]", "touch:size-10", "motion-reduce:transition-none"]));
  expect(classes(html, "button")).not.toContain("text-ink-secondary");
  expect(headerIconButtonCls.split(" ")).toEqual(expect.arrayContaining(["active:bg-ink/[0.08]", "touch:size-10", "duration-[120ms]"]));
});
