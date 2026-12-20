import { expect, test } from 'e2e';
import { findBotByName, openBotChat } from './support.ts';

test('voice call opens without a microphone and hangs up back to chat', { platforms: ['web'] }, async ({ app, screen, request, platform }) => {
  const marvin = await findBotByName(request, 'Marvin');
  await openBotChat(app, screen, platform, marvin.id);

  await screen.getByTestId('voice').tap();
  await expect(screen.getByTestId('voice-call'), 'voice call dialog is open').toBeVisible();
  await expect(screen.getByTestId('hang-up'), 'voice call shows the hang-up control').toBeVisible();
  await expect(screen.getByTestId('voice-input'), 'typed input stays available when no microphone is usable').toBeVisible();

  await screen.getByTestId('hang-up').tap();
  await expect(screen.getByTestId('voice-call'), 'hang-up closes the voice call dialog').toBeHidden();
  await expect(screen.getByTestId('hang-up'), 'hang-up control is gone after closing').toBeHidden();
  await expect(screen.getByTestId('composer'), 'chat composer is back after hanging up').toBeVisible();
  await expect(screen.getByTestId('voice'), 'voice control is available again in chat').toBeVisible();
  await app.screenshot('voice-hangup');
});
