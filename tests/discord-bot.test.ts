import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSlashCommands } from '../src/bot/bot.ts';
import { truncateDiscordMessage } from '../src/bot/discord-sender.ts';
import {
  buildDatePickerKeyboard,
  buildDestinationPickerKeyboard,
  buildMainMenuKeyboard,
  buildManualCheckKeyboard,
  buildOriginPickerKeyboard,
  buildResumeKeyboard,
  buildWatchAlertKeyboard,
  buildWatchListKeyboard,
} from '../src/bot/keyboards.ts';
import type { WatchRow } from '../src/domain/types.ts';

function assertValidDiscordRows(
  rows: ReturnType<typeof buildMainMenuKeyboard>,
  label: string,
): void {
  assert.ok(
    rows.length >= 1 && rows.length <= 5,
    `${label}: expected 1..5 ActionRows, got ${rows.length}`,
  );
  for (const r of rows) {
    const json = r.toJSON();
    assert.ok(
      json.components.length >= 1 && json.components.length <= 5,
      `${label}: expected 1..5 buttons in row, got ${json.components.length}`,
    );
  }
}

describe('Discord Slash Commands, Keyboards & Message Limits', () => {
  it('registers all 7 slash commands with valid names and options', () => {
    const commands = buildSlashCommands();
    const names = commands.map((c) => c.name);
    assert.deepEqual(names, [
      'start',
      'watch',
      'check',
      'list',
      'stop',
      'status',
      'resume',
    ]);
  });

  it('keeps all button keyboards within Discord 5-row and 5-button limits', () => {
    assertValidDiscordRows(buildMainMenuKeyboard(), 'mainMenu');
    assertValidDiscordRows(buildOriginPickerKeyboard('w'), 'originPicker');
    assertValidDiscordRows(
      buildDestinationPickerKeyboard('w', 'LLG'),
      'destinationPicker',
    );
    assertValidDiscordRows(
      buildDatePickerKeyboard('w', 'LLG', 'KPT', 0),
      'datePicker(0)',
    );
    assertValidDiscordRows(
      buildDatePickerKeyboard('c', 'LLG', 'KPT', 8),
      'datePicker(8)',
    );
    assertValidDiscordRows(buildWatchAlertKeyboard(12), 'watchAlert');
    assertValidDiscordRows(
      buildManualCheckKeyboard('LLG', 'KPT', '2026-12-05'),
      'manualCheck(new)',
    );
    assertValidDiscordRows(
      buildManualCheckKeyboard('LLG', 'KPT', '2026-12-05', 12),
      'manualCheck(existing)',
    );
    assertValidDiscordRows(buildResumeKeyboard(), 'resume');

    // Even with 10 active watches, watch list keyboard must stay <= 5 rows
    const manyWatches: WatchRow[] = Array.from({ length: 10 }, (_, idx) => ({
      id: idx + 1,
      chat_id: '123456789',
      origin_code: 'LLG',
      dest_code: 'KPT',
      departure_date: '2027-02-10',
      status: 'ACTIVE',
      last_alert_tier: 'NONE',
      last_checked_at: null,
      created_at: '2026-11-28T00:00:00.000Z',
    }));
    assertValidDiscordRows(
      buildWatchListKeyboard(manyWatches),
      'watchList(10)',
    );
  });

  it('truncates messages exceeding Discord 2000-char limit', () => {
    const shortText = 'Halo Discord';
    assert.equal(truncateDiscordMessage(shortText), shortText);

    const longText = 'A'.repeat(2500);
    const truncated = truncateDiscordMessage(longText);
    assert.ok(truncated.length <= 2000);
    assert.match(truncated, /\(terpotong\)$/);
  });
});
