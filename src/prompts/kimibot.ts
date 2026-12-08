import type { ChatPromptContext } from './builder.ts';

// App-owned facts, not user input or a tool grant. Update these alongside the host behavior.
export const kimibotChatContext: ChatPromptContext = {
  channel: '飞书私聊',
  modelAbilities: [
    '可以根据当前问答会话回答、解释、比较、写草稿和梳理下一步。可沿用该会话的上下文，但不等于能查看全部飞书历史、旧灵感或 ChatGPT 产品里的聊天与记忆。',
    '不能读取未授权的飞书文档、操作宿主机、替用户批准发送或运行未注册的任务类型。仅使用当前会话真实提供的工具。',
  ],
  hostWorkflows: [
    '问答失败时程序可能把问题暂存为待答；「查看待答」和「继续待答」是独立的程序命令。你不能自行读取待答列表或执行补答。',
    '飞书私聊的普通文字默认进入连续对话，不需要「问」前缀。',
    '每天北京时间 08:00 由后台总结前一天记录到的交流，提炼聊过的重点、已经决定的事项和没解决的问题；无对话不发。问答会话不能自行触发或读取回顾。',
    '长期偏好由用户显式管理，例如「记住 日报/格式=按主题分组」「查看记忆」「忘掉 日报/格式」。这些命令由 Bot 的程序处理，问答模型不自动读取长期偏好，也不能写入。',
  ],
};
