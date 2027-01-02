import { lazyScreen } from "./lazy-screen-factory";

// Secondary overlays, modals, and rich message renderers split out of the eager App chunk.
export const LazyWidgetMessage = lazyScreen("WidgetMessage", async () => (await import("./widget/WidgetMessage")).WidgetMessage);
export const LazyAppMessage = lazyScreen("AppMessage", async () => (await import("./app/AppMessage")).AppMessage);
export const LazyTemplateChatCard = lazyScreen("TemplateChatCard", async () => (await import("./TemplateCard")).TemplateChatCard);
export const LazyWelcomeGate = lazyScreen("WelcomeGate", async () => (await import("./onboarding/WelcomeGate")).WelcomeGate);
export const LazyMausBotWelcome = lazyScreen("MausBotWelcome", async () => (await import("./MausBotWelcome")).MausBotWelcome);
export const LazyGuidedTour = lazyScreen("GuidedTour", async () => (await import("./onboarding/GuidedTour")).GuidedTour);
export const LazyFirstConversationTour = lazyScreen("FirstConversationTour", async () => (await import("./onboarding/FirstConversationTour")).FirstConversationTour);
export const LazyConversationShareDialogs = lazyScreen("ConversationShareDialogs", async () => (await import("./conversation-share/ConversationShareDialogs")).ConversationShareDialogs);
export const LazyEngineSetup = lazyScreen("EngineSetup", async () => (await import("./EngineSetup")).EngineSetup);
export const LazyCallOverlay = lazyScreen("CallOverlay", async () => (await import("./CallView")).CallOverlay);
export const LazyCallButton = lazyScreen("CallButton", async () => (await import("./CallView")).CallButton);
export const LazyGroupCallButton = lazyScreen("GroupCallButton", async () => (await import("./GroupCallView")).GroupCallButton);
export const LazyRoomHeaderCallButton = lazyScreen("RoomHeaderCallButton", async () => (await import("./GroupCallView")).RoomHeaderCallButton);
export const LazyLiveCallBar = lazyScreen("LiveCallBar", async () => (await import("./LiveCallBar")).LiveCallBar);
export const LazyCallRecordRow = lazyScreen("CallRecordRow", async () => (await import("./CallRecordRow")).CallRecordRow);
export const LazyHelperIntro = lazyScreen("HelperIntro", async () => (await import("./HelperIntro")).HelperIntro);
export const LazyModelPicker = lazyScreen("ModelPicker", async () => (await import("./ModelPicker")).ModelPicker);
export const LazyChatFindBar = lazyScreen("ChatFindBar", async () => (await import("./ChatFindBar")).ChatFindBar);
export const LazyCitationSelectionToolbar = lazyScreen("CitationSelectionToolbar", async () => (await import("./CitationUI")).CitationSelectionToolbar);
export const LazyClaudeUpdatePrompt = lazyScreen("ClaudeUpdatePrompt", async () => (await import("./ClaudeUpdatePrompt")).ClaudeUpdatePrompt);
export const LazyMacCuaRecoveryActions = lazyScreen("MacCuaRecoveryActions", async () => (await import("./MacCuaRecoveryActions")).MacCuaRecoveryActions);
export const LazyTrialCreditNotice = lazyScreen("TrialCreditNotice", async () => (await import("./TrialCreditNotice")).TrialCreditNotice);
export const LazySecretRequestCard = lazyScreen("SecretRequestCard", async () => (await import("./SecretRequestCard")).SecretRequestCard);
export const LazySignInRequestCard = lazyScreen("SignInRequestCard", async () => (await import("./SignInRequestCard")).SignInRequestCard);
export const LazyConnectorCard = lazyScreen("ConnectorCard", async () => (await import("./ConnectorCard")).ConnectorCard);
