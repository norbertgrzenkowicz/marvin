import { randomUUID } from 'node:crypto';
import { expect, type APIRequest, type App, type Screen } from 'e2e';

export const DEFAULT_API_BASE = 'http://127.0.0.1:18787';
export const POLL_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 100;

export interface BotRecord {
  id: string;
  placement?: string;
  name: string;
  color: string;
  role: string;
  language: string;
  voice: string;
  speed: number;
  provider: string;
  notify: boolean;
}

export interface MessageRecord {
  id: string;
  botId: string;
  role: 'user' | 'assistant';
  text: string;
  at: number;
  jobId: string;
  channel: string;
}

export interface MemoryRecord {
  id: string;
  botId: string;
  key: string;
  text: string;
}

export interface FlowNodeRecord {
  id: string;
  botId: string;
  text: string;
  after: string[];
}

export interface FlowRecord {
  id: string;
  botId: string;
  name: string;
  nodes: FlowNodeRecord[];
}

export interface JobRecord {
  id: string;
  botId: string;
  flowId?: string;
  text: string;
  status: string;
  at: number;
  due: number;
  error: string;
  channel: string;
}

export interface State {
  bots: BotRecord[];
  messages: MessageRecord[];
  memories: MemoryRecord[];
  flows: FlowRecord[];
  jobs: JobRecord[];
  routines: { id: string; name: string; botId: string; every: number; enabled: boolean; onlyChanges: boolean; text: string }[];
}

export interface ChatTurn {
  user: MessageRecord;
  reply: MessageRecord;
}

export function apiBase(): string {
  return (process.env.MARVIN_URL ?? DEFAULT_API_BASE).replace(/\/+$/, '');
}

export function uniqueRunId(): string {
  return randomUUID().replaceAll('-', '').slice(0, 10);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchState(request: APIRequest): Promise<State> {
  const response = await request.get(`${apiBase()}/api/state`);
  expect(response.status, 'GET /api/state returns 200').toBe(200);
  const state = await response.json<State>();
  expect(Array.isArray(state.bots), '/api/state.bots is an array').toBe(true);
  expect(Array.isArray(state.messages), '/api/state.messages is an array').toBe(true);
  expect(Array.isArray(state.memories), '/api/state.memories is an array').toBe(true);
  expect(Array.isArray(state.flows), '/api/state.flows is an array').toBe(true);
  expect(Array.isArray(state.jobs), '/api/state.jobs is an array').toBe(true);
  return state;
}

export async function pollState<T>(
  request: APIRequest,
  read: (state: State) => T | undefined,
  description: string,
  timeoutMs = POLL_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await fetchState(request);
    const value = read(state);
    if (value !== undefined) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

export async function findBotByName(request: APIRequest, name: string): Promise<BotRecord> {
  return pollState(request, (state) => state.bots.find((bot) => bot.name === name), `bot named "${name}"`);
}

export function memoryFor(state: State, botId: string, key: string): MemoryRecord | undefined {
  return state.memories.find((memory) => memory.botId === botId && memory.key === key);
}

export async function waitForMemory(
  request: APIRequest,
  botId: string,
  key: string,
  text: string,
): Promise<MemoryRecord> {
  return pollState(
    request,
    (state) => {
      const memory = memoryFor(state, botId, key);
      return memory && memory.text === text ? memory : undefined;
    },
    `memory "${key}" = "${text}" for bot "${botId}"`,
  );
}

export async function expectNoMemory(
  request: APIRequest,
  botId: string,
  key: string,
  timeoutMs = POLL_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await fetchState(request);
    if (!memoryFor(state, botId, key)) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Memory "${key}" for bot "${botId}" is still present after ${timeoutMs}ms`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

export async function removeMemoriesByKey(request: APIRequest, key: string): Promise<void> {
  const state = await fetchState(request);
  for (const memory of state.memories.filter((item) => item.key === key)) {
    const response = await request.post(`${apiBase()}/api/remove`, {
      json: { kind: 'memory', id: memory.id },
    });
    expect(response).toBeOK();
  }
}

export async function openStartScreen(app: App, screen: Screen, platform: string): Promise<void> {
  await app.open();
  if (platform === 'ios') {
    await expect(screen.getByTestId('inbox'), 'iOS app opens on the inbox').toBeVisible();
  }
}

export async function openBotChat(
  app: App,
  screen: Screen,
  platform: string,
  botId: string,
): Promise<void> {
  await openStartScreen(app, screen, platform);
  const entry = screen.getByTestId(`bot-${botId}`);
  await expect(entry, `bot-${botId} is visible in the bot navigation`).toBeVisible();
  await entry.tap();
  await expect(screen.getByTestId('composer'), `composer for bot-${botId} is visible`).toBeVisible();
}

export async function createBotThroughUi(
  app: App,
  screen: Screen,
  platform: string,
  request: APIRequest,
  name: string,
): Promise<BotRecord> {
  const before = await fetchState(request);
  const existingIds = new Set(before.bots.map((bot) => bot.id));
  await openStartScreen(app, screen, platform);
  await expect(screen.getByTestId('new-bot'), 'new-bot is available on the start screen').toBeVisible();
  await screen.getByTestId('new-bot').tap();
  await expect(screen.getByTestId('bot-name'), 'bot name field is visible').toBeVisible();
  await screen.getByTestId('bot-name').fill(name);
  const save = platform === 'ios' ? screen.getByRole('button', { name: 'Create', exact: true }) : screen.getByTestId('save-bot');
  await save.tap();
  const bot = await pollState(
    request,
    (state) => state.bots.find((item) => item.name === name && !existingIds.has(item.id)),
    `new bot named "${name}"`,
  );
  if (platform === 'web') {
    await expect(screen.getByTestId(`bot-${bot.id}`), 'the new bot owns the composer').toHaveAttribute('aria-current', 'page');
  }
  await expect(screen.getByTestId('composer'), 'saving a new bot opens its chat').toBeVisible();
  return bot;
}

export async function fillComposer(screen: Screen, text: string) {
  const composer = screen.getByTestId('composer');
  // On iOS the keyboard moves the field away from the initial tap coordinates.
  await composer.tap();
  await expect(composer).toBeFocused();
  await composer.fill(text);
}

export async function sendChatCommand(
  screen: Screen,
  request: APIRequest,
  botId: string,
  text: string,
): Promise<ChatTurn> {
  const before = await fetchState(request);
  const baseline = new Set(before.messages.map((message) => message.id));

  await fillComposer(screen, text);
  await screen.getByTestId('send').tap();

  const turn = await pollState(
    request,
    (state) => {
      const fresh = state.messages.filter(
        (message) =>
          !baseline.has(message.id) &&
          message.botId === botId &&
          message.channel === 'chat',
      );
      const user = fresh.find((message) => message.role === 'user' && message.text === text);
      const reply = user
        ? fresh.find((message) => message.role === 'assistant' && message.jobId === user.jobId)
        : undefined;
      return user && reply ? { user, reply } : undefined;
    },
    `chat reply from bot "${botId}" to ${JSON.stringify(text)}`,
  );

  await expect(
    screen.getByTestId('message-assistant').filter({ hasText: turn.reply.text }).last(),
    'assistant bubble shows the reply text for the submitted job',
  ).toHaveText(turn.reply.text);

  return turn;
}
