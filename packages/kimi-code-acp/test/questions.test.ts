import { describe, expect, it } from 'vitest';

import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
} from '@agentclientprotocol/sdk/unstable';
import type { QuestionItem } from '@moonshot-ai/agent-core-v2';

import { questionAnswersFromElicitation, questionFormRequest } from '../src/questions';

type Schema = { safeParse: (value: unknown) => { success: boolean; error?: { issues: unknown } } };

const v1 = (await import(
  new URL(
    '../node_modules/@agentclientprotocol/sdk/dist/v1/unstable/schema/zod.gen.js',
    import.meta.url,
  ).href
)) as Record<string, Schema>;
const v2 = (await import(
  new URL(
    '../node_modules/@agentclientprotocol/sdk/dist/v2/schema/zod.gen.js',
    import.meta.url,
  ).href
)) as Record<string, Schema>;

function expectValid(schema: Schema, value: unknown, label: string): void {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${label} is invalid: ${JSON.stringify(parsed.error?.issues).slice(0, 800)}`);
  }
}

const questions: QuestionItem[] = [
  {
    question: 'Which database should we use?',
    header: 'Database',
    body: 'Pick what the service already runs.',
    options: [
      { label: 'Postgres', description: 'Managed, relational.' },
      { label: 'SQLite', description: 'Embedded.' },
    ],
  },
  {
    question: 'Which features should ship?',
    header: 'Features',
    options: [{ label: 'Auth' }, { label: 'Billing', description: 'Invoices.' }, { label: 'Search' }],
    multiSelect: true,
  },
  {
    question: 'Anything else?',
    options: [{ label: 'Yes' }, { label: 'No' }],
  },
];

function form(entries = questions): Extract<CreateElicitationRequest, { mode: 'form' }> {
  return questionFormRequest('session_test', '7:call_q', entries);
}

function accepted(content: Record<string, unknown>): CreateElicitationResponse {
  return { action: 'accept', content: content as never };
}

describe('questionFormRequest', () => {
  it('asks every question in one form, keyed by index', () => {
    const request = form();
    expect(request).toMatchObject({
      sessionId: 'session_test',
      toolCallId: '7:call_q',
      mode: 'form',
      message: questions.map((question) => question.question).join('\n'),
    });
    const properties = request.requestedSchema.properties ?? {};
    expect(Object.keys(properties)).toEqual([
      'q0',
      'q0_other',
      'q1',
      'q1_other',
      'q2',
      'q2_other',
    ]);
    expect(properties['q0']).toMatchObject({
      type: 'string',
      title: 'Database',
      description: 'Pick what the service already runs.',
      oneOf: [
        { const: 'Postgres', title: 'Postgres', description: 'Managed, relational.' },
        { const: 'SQLite', title: 'SQLite', description: 'Embedded.' },
      ],
    });
    expect(properties['q1']).toMatchObject({
      type: 'array',
      title: 'Features',
      items: {
        anyOf: [
          { const: 'Auth', title: 'Auth' },
          { const: 'Billing', title: 'Billing', description: 'Invoices.' },
          { const: 'Search', title: 'Search' },
        ],
      },
    });
    // A question with a header keeps it as the field title; the question text
    // is still in the message, so a client that ignores descriptions asks it.
    expect(properties['q2']).toMatchObject({
      type: 'string',
      title: 'Anything else?',
    });
    expect(request.message).toContain('Which database should we use?');
    expect(request.message).toContain('Anything else?');
    // Nothing is required: a question may be skipped, as in the TUI.
    expect(request.requestedSchema).not.toHaveProperty('required');
    expectValid(v1['zCreateElicitationRequest']!, request, 'v1 elicitation');
    expectValid(v2['zCreateElicitationRequest']!, request, 'v2 elicitation');
  });

  it('carries a single question as the message and keeps the header as the title', () => {
    const request = form([questions[0]!]);
    expect(request.message).toBe('Which database should we use?');
    expect(request.requestedSchema.properties?.['q0']).toMatchObject({ title: 'Database' });
  });

  it('gives every question its own Other field', () => {
    const request = form();
    expect(request.requestedSchema.properties?.['q0_other']).toMatchObject({
      type: 'string',
      title: 'Other',
      description: 'Type your own answer, or add a note to the option you choose (optional).',
    });
    expect(request.requestedSchema.properties?.['q1_other']).toMatchObject({
      description: 'Type your own answer to add it to the selection above (optional).',
    });
  });

  it('renders a question without options as free text', () => {
    const request = form([{ question: 'Anything else?', options: [] }]);
    const field = request.requestedSchema.properties?.['q0'];
    expect(field).toMatchObject({ type: 'string' });
    expect(field).not.toHaveProperty('oneOf');
    // The main field is already free text; a second Other box would repeat it.
    expect(request.requestedSchema.properties).not.toHaveProperty('q0_other');
    expectValid(v1['zCreateElicitationRequest']!, request, 'v1 elicitation');
  });

  it('honours the engine Other label and description', () => {
    const request = form([
      {
        question: 'Pick',
        options: [{ label: 'A' }, { label: 'B' }],
        otherLabel: 'Something else',
        otherDescription: 'Type it.',
      },
    ]);
    expect(request.requestedSchema.properties?.['q0_other']).toMatchObject({
      title: 'Something else',
      description: 'Type it.',
    });
  });
});

describe('questionAnswersFromElicitation', () => {
  it('maps a single pick, a multi pick and a free-text answer', () => {
    const answers = questionAnswersFromElicitation(
      questions,
      accepted({ q0: 'Postgres', q1: ['Auth', 'Billing'], q2_other: 'Yes, write docs' }),
    );
    expect(answers).toEqual({
      'Which database should we use?': 'Postgres',
      'Which features should ship?': 'Auth, Billing',
      'Anything else?': 'Yes, write docs',
    });
  });

  it('adds Other to a multi-select answer', () => {
    const answers = questionAnswersFromElicitation(
      questions,
      accepted({ q1: ['Auth'], q1_other: 'Billing' }),
    );
    expect(answers).toEqual({ 'Which features should ship?': 'Auth, Billing' });
  });

  it('orders multi-select picks by the question options, not the client array', () => {
    const answers = questionAnswersFromElicitation(
      questions,
      accepted({ q1: ['Search', 'Auth'] }),
    );
    expect(answers).toEqual({ 'Which features should ship?': 'Auth, Search' });
  });

  it('quotes a multi-select label containing the separator', () => {
    const question: QuestionItem = {
      question: 'Which cache?',
      options: [{ label: 'Redis, not Memcached' }, { label: 'Both' }],
      multiSelect: true,
    };
    const answers = questionAnswersFromElicitation(
      [question],
      accepted({ q0: ['Both', 'Redis, not Memcached'] }),
    );
    expect(answers).toEqual({ 'Which cache?': '"Redis, not Memcached", Both' });
  });

  it('quotes an Other answer containing the separator', () => {
    const answers = questionAnswersFromElicitation(
      questions,
      accepted({ q1: ['Auth'], q1_other: 'Billing, really' }),
    );
    expect(answers).toEqual({
      'Which features should ship?': 'Auth, "Billing, really"',
    });
  });

  it('keeps non-option values after the labels and does not duplicate Other', () => {
    const answers = questionAnswersFromElicitation(
      questions,
      accepted({ q1: ['Custom', 'Search', 'Auth', 'Auth'], q1_other: 'Auth' }),
    );
    expect(answers).toEqual({ 'Which features should ship?': 'Auth, Search, Custom' });
  });

  it('keeps both a single-select choice and its Other note', () => {
    const answers = questionAnswersFromElicitation(
      questions,
      accepted({ q0: 'SQLite', q0_other: 'DuckDB' }),
    );
    expect(answers).toEqual({ 'Which database should we use?': 'SQLite (note: DuckDB)' });
  });

  it('uses Other as the answer when nothing was picked', () => {
    const answers = questionAnswersFromElicitation(
      questions,
      accepted({ q0_other: 'DuckDB' }),
    );
    expect(answers).toEqual({ 'Which database should we use?': 'DuckDB' });
  });

  it('treats decline, cancel and an empty accept as dismissed', () => {
    expect(
      questionAnswersFromElicitation(questions, {
        action: 'decline',
      } as CreateElicitationResponse),
    ).toBeNull();
    expect(questionAnswersFromElicitation(questions, accepted({}))).toBeNull();
    expect(
      questionAnswersFromElicitation(questions, accepted({ q1: [], q0_other: '  ' })),
    ).toBeNull();
  });

  it('ignores values of the wrong type instead of stringifying them', () => {
    const answers = questionAnswersFromElicitation(
      questions,
      accepted({ q0: 42, q1: ['Auth', 7], q2: false }),
    );
    expect(answers).toEqual({ 'Which features should ship?': 'Auth' });
  });
});

