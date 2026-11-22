// Every persona-voiced message (chat replies and proactive pings) uses the
// same model so the persona sounds the same whichever path wrote it.
export const CHAT_MODEL = "gpt-6.1-terra";
export const CHAT_REASONING = {effort: "low"} as const;
