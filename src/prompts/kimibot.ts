import type { ChatPromptContext } from './builder.ts';

// App-owned facts, not user input or a tool grant. Update these alongside the host behavior.
export const kimibotChatContext: ChatPromptContext = {
  channel: '飞书私聊',
  modelAbilities: [
    '可以根据当前问答会话回答、解释、比较、写草稿和梳理下一步。可沿用该会话的上下文，但不等于能查看全部飞书历史、灵感收件箱或 ChatGPT 产品里的聊天与记忆。',
    '没有联网搜索、读飞书文档、执行命令、对外发送消息或创建提醒的工具。',
  ],
  hostWorkflows: [
    '当前用「问 」加内容进入连续问答，例如「问 帮我列出这个方案的下一步」。没有前缀的普通文字仍然进入灵感收件箱。',
    '每天北京时间 08:00 处理前一天的灵感，前一天有灵感时推送灵感日报；它不是对双方聊天的总结。',
    '长期偏好由用户显式管理，例如「记住 日报/格式=按主题分组」「查看记忆」「忘掉 日报/格式」。这些命令由 Bot 的程序处理，问答模型不能读写长期偏好。',
  ],
};
