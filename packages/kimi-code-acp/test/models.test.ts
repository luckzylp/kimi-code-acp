import { describe, expect, it } from 'vitest';

import { mergeModelEntries, startingThinking } from '../src/models';

describe('startingThinking', () => {
  it('uses the declared default effort when the model offers it', () => {
    const models = [
      { id: 'm', name: 'M', supportEfforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
    ];
    expect(startingThinking(models, 'm')).toBe('high');
  });

  it('picks the middle offered effort when no default is declared', () => {
    const models = [{ id: 'm', name: 'M', supportEfforts: ['low', 'medium', 'high'] }];
    expect(startingThinking(models, 'm')).toBe('medium');
  });

  it('starts an always-thinking model on and a plain model off', () => {
    expect(startingThinking([{ id: 'a', name: 'A', alwaysThinking: true }], 'a')).toBe('on');
    expect(startingThinking([{ id: 'b', name: 'B' }], 'b')).toBe('off');
  });
});

describe('mergeModelEntries', () => {
  it('enriches configured models and appends catalog-only models', () => {
    const merged = mergeModelEntries(
      [{ id: 'fake', name: 'Fake', provider: 'fake' }],
      [
        { provider: 'fake', model: 'fake', capabilities: ['always_thinking'], support_efforts: ['low', 'high'], default_effort: 'low' },
        { provider: 'kimi', model: 'kimi-code', display_name: 'Kimi Code', support_efforts: ['low', 'medium', 'high'] },
      ],
    );
    expect(merged[0]).toMatchObject({ id: 'fake', supportEfforts: ['low', 'high'], defaultEffort: 'low', alwaysThinking: true });
    expect(merged[1]).toMatchObject({ id: 'kimi-code', name: 'Kimi Code', provider: 'kimi' });
  });
});
