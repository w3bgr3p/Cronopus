const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error('Telegram credentials are unavailable');

let result;
try {
  const response = await fetch(`https://api.telegram.org/bot${token}/deleteMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: '-1002225536706', message_id: 373 }),
    signal: AbortSignal.timeout(30000),
  });
  result = await response.json();
} catch {
  throw new Error('Telegram did not confirm the deletion');
}
if (result.ok && result.result === true) {
  console.log('Telegram deleted the original message 373.');
} else if (result.error_code === 400 && /message to delete not found/i.test(result.description || '')) {
  console.log('Telegram reports that original message 373 is already absent.');
} else {
  throw new Error(String(result.description || 'Unexpected response').replaceAll(token, '[redacted]'));
}
