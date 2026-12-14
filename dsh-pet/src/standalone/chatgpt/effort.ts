export const CHATGPT_EFFORTS = ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ChatGPTEffort = (typeof CHATGPT_EFFORTS)[number];
