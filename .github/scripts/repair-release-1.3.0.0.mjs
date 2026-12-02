import { buildMessages } from './telegram-release.mjs';

const messageId = 373;
const chatId = '-1002225536706';
const topicId = 332;
const tag = 'v1.3.0.0';
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token || !process.env.GH_TOKEN) throw new Error('Required credentials are unavailable');

const source = await fetch(`https://api.github.com/repos/w3bgr3p/Cronopus/releases/tags/${tag}`, {
  headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json' },
  signal: AbortSignal.timeout(15000),
});
if (!source.ok) throw new Error(`Release lookup returned HTTP ${source.status}`);
const release = await source.json();
const notes = release.body.trim().split(/\r?\n/);
if (release.tag_name !== tag || notes.length !== 9 || notes.some(line => !line.startsWith('- '))) {
  throw new Error('The release does not contain the verified flat list of changes');
}
const messages = buildMessages(release);
if (messages.length !== 1) throw new Error('The corrected notes must fit the original message');

let result;
try {
  const response = await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, ...messages[0] }),
    signal: AbortSignal.timeout(30000),
  });
  result = await response.json();
} catch {
  throw new Error('Telegram did not confirm the edit');
}
if (!result.ok) {
  const reason = String(result.description || 'invalid API response').replaceAll(token, '[redacted]');
  throw new Error(`Telegram edit failed: ${reason}`);
}
const message = result.result;
if (message.message_id !== messageId || String(message.chat?.id) !== chatId ||
    message.message_thread_id !== topicId || !message.edit_date) {
  throw new Error('Telegram did not return the expected edited message');
}
const content = JSON.stringify(message.rich_message);
if (!content?.includes('Show servers in task tree') || content.includes('Since 1.2.0.0') ||
    content.includes('since the previous stable release')) {
  throw new Error('Telegram returned unexpected message content');
}
console.log(`Confirmed edited Telegram message ${messageId} in topic ${topicId}.`);
