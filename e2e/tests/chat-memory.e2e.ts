import { expect, test } from 'e2e';
import {
  expectNoMemory,
  findBotByName,
  openBotChat,
  removeMemoriesByKey,
  sendChatCommand,
  uniqueRunId,
  waitForMemory,
} from './support.ts';

test('/help lists /remember in Marvin chat', async ({ app, screen, request, platform }) => {
  const marvin = await findBotByName(request, 'Marvin');
  await openBotChat(app, screen, platform, marvin.id);

  const { reply } = await sendChatCommand(screen, request, marvin.id, '/help');
  expect(reply.text, '/help reply includes /remember').toContain('/remember');

  await app.screenshot('chat-help');
});

test('/remember, /recall and /forget round-trip a unique key and value in Marvin chat', async ({ app, screen, request, platform }) => {
  const marvin = await findBotByName(request, 'Marvin');
  const runId = uniqueRunId();
  const key = `e2e_note_${runId}`;
  const value = `value_${runId}`;

  try {
    await openBotChat(app, screen, platform, marvin.id);

    const saved = await sendChatCommand(screen, request, marvin.id, `/remember ${key}=${value}`);
    expect(saved.reply.text, '/remember reply starts with Saved').toMatch(/^Saved\b/);
    const memory = await waitForMemory(request, marvin.id, key, value);
    expect(memory.key).toBe(key);
    expect(memory.text).toBe(value);

    const recalled = await sendChatCommand(screen, request, marvin.id, '/recall');
    expect(recalled.reply.text, '/recall reply contains the exact remembered value').toContain(value);
    await expect(screen.getByTestId('message-assistant').last(), 'the newest assistant bubble shows the recalled value').toContainText(value);

    const forgot = await sendChatCommand(screen, request, marvin.id, `/forget ${key}`);
    expect(forgot.reply.text, '/forget reply starts with Forgot').toMatch(/^Forgot\b/);
    await expectNoMemory(request, marvin.id, key);

    const recallAfterForget = await sendChatCommand(screen, request, marvin.id, '/recall');
    expect(recallAfterForget.reply.text, '/recall after /forget must not return the forgotten value').not.toContain(value);

    await app.screenshot('chat-memory-roundtrip');
  } finally {
    await removeMemoriesByKey(request, key);
  }
});
