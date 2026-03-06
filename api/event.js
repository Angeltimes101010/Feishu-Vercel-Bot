// @version Vercel-1.0 去除 AirCode 依赖，改写为 Vercel 规范，使用内存实现短期记忆
const lark = require("@larksuiteoapi/node-sdk");
const axios = require("axios");
const { Configuration, OpenAIApi } = require("openai");

// ================= 1. 环境变量与配置 =================
// 填入你提供的飞书凭证
const FEISHU_APP_ID = process.env.APPID || "cli_a923845caaf85bd9"; 
const FEISHU_APP_SECRET = process.env.SECRET || "pZY2qxBHfXNkHgLMCdbyneYvGnahpF6M"; 
const FEISHU_BOTNAME = process.env.BOTNAME || "虾球"; 
const OPENAI_KEY = process.env.KEY ; // OpenAI Key
const OPENAI_MODEL = process.env.MODEL || "gpt-3.5-turbo"; 
const OPENAI_MAX_TOKEN = process.env.MAX_TOKEN || 1024; 

const configuration = new Configuration({ apiKey: OPENAI_KEY });
const openai = new OpenAIApi(configuration);
const client = new lark.Client({
  appId: FEISHU_APP_ID,
  appSecret: FEISHU_APP_SECRET,
  disableTokenCache: false,
});

// ================= 2. Vercel 内存数据库替代方案 =================
// 替代 aircode.db.table("event") 和 "msg"
const eventCache = new Set(); // 用于记录处理过的 event_id，防止飞书重复发送
const msgCache = new Map();   // 用于保存每个 sessionId 的历史对话记录

function logger(param, ...args) {
  console.log(`[Vercel-Bot]`, param, ...args);
}

// ================= 3. 核心功能函数 =================
async function getOpenaiImageUrl(prompt){
  const resp = await openai.createImage({ prompt: prompt, n: 1, size: "1024x1024" });
  return resp.data.data[0].url;
}

// 回复消息给飞书
async function reply(messageId, content) {
  try {
    return await client.im.message.reply({
      path: { message_id: messageId },
      data: {
        content: JSON.stringify({ text: content }),
        msg_type: "text",
      },
    });
  } catch(e) {
    logger("send message to feishu error", e.message, messageId);
  }
}

// 构造带历史记录的 Prompt
async function buildConversation(sessionId, question) {
  let prompt = [];
  const historyMsgs = msgCache.get(sessionId) || [];
  for (const conversation of historyMsgs) {
      prompt.push({"role": "user", "content": conversation.question});
      prompt.push({"role": "assistant", "content": conversation.answer});
  }
  prompt.push({"role": "user", "content": question});
  return prompt;
}

// 存入内存历史记录
async function saveConversation(sessionId, question, answer) {
  const msgSize = question.length + answer.length;
  let historyMsgs = msgCache.get(sessionId) || [];
  historyMsgs.push({ question, answer, msgSize });
  
  // 检查是否超过 Token 限制，超过则剔除最老的记录 (FIFO)
  let totalSize = historyMsgs.reduce((sum, msg) => sum + msg.msgSize, 0);
  while (totalSize > OPENAI_MAX_TOKEN && historyMsgs.length > 0) {
    const removed = historyMsgs.shift();
    totalSize -= removed.msgSize;
  }
  msgCache.set(sessionId, historyMsgs);
}

// 清除会话
async function clearConversation(sessionId) {
  msgCache.delete(sessionId);
}

// 指令处理
async function cmdProcess(cmdParams) {
  if (cmdParams && cmdParams.action.startsWith("/image")) {
    let prompt = cmdParams.action.substring(7);
    logger("Generating image for: " + prompt);
    let url = await getOpenaiImageUrl(prompt);
    await reply(cmdParams.messageId, url);
    return { code: 0 };
  }
  switch (cmdParams && cmdParams.action) {
    case "/help": await cmdHelp(cmdParams.messageId); break;
    case "/clear": await cmdClear(cmdParams.sessionId, cmdParams.messageId); break;
    default: await cmdHelp(cmdParams.messageId); break;
  }
  return { code: 0 };
} 

async function cmdHelp(messageId) {
  const helpText = `指令使用指南\nUsage:\n  /clear  清除上下文\n  /help   获取更多帮助\n  /image 提示词  生成图片`;
  await reply(messageId, helpText);
}

async function cmdClear(sessionId, messageId) {
  await clearConversation(sessionId);
  await reply(messageId, "✅ 记忆已清除");
}

// 调用 OpenAI
async function getOpenAIReply(prompt) {
  const data = JSON.stringify({ model: OPENAI_MODEL, messages: prompt });
  const config = {
    method: "post",
    maxBodyLength: Infinity,
    url: "https://api.openai.com/v1/chat/completions",
    headers: {
      Authorization: `Bearer ${OPENAI_KEY}`,
      "Content-Type": "application/json",
    },
    data: data,
    timeout: 50000
  };

  try {
      const response = await axios(config);
      if (response.status === 429) return '问题太多了，我有点眩晕，请稍后再试';
      return response.data.choices[0].message.content.replace("\n\n", "");
  } catch(e) {
      logger(e.response ? e.response.data : e.message);
      return "问题太难了 出错了. (uДu〃).";
  }
}

async function handleReply(userInput, sessionId, messageId, eventId) {
  const question = userInput.text.replace("@_user_1", "").trim();
  logger("question: " + question);
  
  if (question.startsWith("/")) {
    return await cmdProcess({ action: question, sessionId, messageId });
  }
  
  const prompt = await buildConversation(sessionId, question);
  const openaiResponse = await getOpenAIReply(prompt);
  await saveConversation(sessionId, question, openaiResponse);
  await reply(messageId, openaiResponse);
  return { code: 0 };
}

// ================= 4. Vercel 标准入口函数 =================
module.exports = async function handler(req, res) {
  // 只允许 POST 和 GET 请求
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  // GET 请求用于自检 (Doctor)
  if (req.method === 'GET') {
    return res.status(200).json({ status: "Vercel Bot is running!", APP_ID: FEISHU_APP_ID });
  }

  const params = req.body;

  // 1. 处理飞书开放平台的 URL 校验 (极其重要，飞书后台配置网址时会用到)
  if (params && params.type === "url_verification") {
    logger("Dealing with url_verification");
    return res.status(200).json({ challenge: params.challenge });
  }

  // 2. 检查必须的参数头
  if (!params || !params.header) {
    return res.status(400).json({ code: 2, message: "Invalid request, missing header" });
  }

  // 3. 处理飞书事件回调
  if (params.header.event_type === "im.message.receive_v1") {
    let eventId = params.header.event_id;
    let messageId = params.event.message.message_id;
    let chatId = params.event.message.chat_id;
    let senderId = params.event.sender.sender_id.user_id;
    let sessionId = chatId + senderId;

    // 事件去重 (Vercel 内存机制)
    if (eventCache.has(eventId)) {
      logger("Skip repeat event:", eventId);
      return res.status(200).json({ code: 1, message: "Repeated event" });
    }
    eventCache.add(eventId);

    // 私聊直接回复
    if (params.event.message.chat_type === "p2p") {
      if (params.event.message.message_type !== "text") {
        await reply(messageId, "暂不支持其他类型的提问");
        return res.status(200).json({ code: 0 });
      }
      const userInput = JSON.parse(params.event.message.content);
      await handleReply(userInput, sessionId, messageId, eventId);
      return res.status(200).json({ code: 0 });
    }

    // 群聊，需 @ 机器人
    if (params.event.message.chat_type === "group") {
      if (!params.event.message.mentions || params.event.message.mentions.length === 0) {
        return res.status(200).json({ code: 0 });
      }
      // 简单判断是否艾特了机器人 (如果你的机器人名字改了，请确保顶部环境变量一致)
      if (params.event.message.mentions[0].name !== FEISHU_BOTNAME) {
        return res.status(200).json({ code: 0 });
      }
      const userInput = JSON.parse(params.event.message.content);
      await handleReply(userInput, sessionId, messageId, eventId);
      return res.status(200).json({ code: 0 });
    }
  }

  return res.status(200).json({ code: 2, message: "Event not handled" });
};