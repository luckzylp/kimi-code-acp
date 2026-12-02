/**
 * AskUserQuestion ↔ ACP elicitation.
 *
 * The engine asks up to four questions in one interaction; ACP carries them as
 * one form elicitation (`elicitation/create`) with one field per question. Fields
 * are keyed by index (`q0`, `q1`, …) so the question text can travel in the
 * message/description instead of doubling as a record key, and every question
 * gets its own free-text "Other" field — the answer the TUI offers for each
 * question.
 *
 * A client without `elicitation.form` cannot be asked: the handler dismisses the
 * question and the engine reports it as unanswered, leaving the model to ask in
 * prose. A permission prompt is deliberately not used as a substitute — it
 * answers "allow/deny", and a client may auto-approve it.
 *
 * Answers use the engine's own shape: a label for a single-select question and a
 * comma-joined label list for a multi-select one. An "Other" answer is the answer
 * when no option was picked; when the user also picked one it is kept as a note
 * (`"label (note: text)"`), because the engine's `QuestionAnswers` has no
 * annotation channel. On a multi-select it joins the picked labels in option
 * order and quotes a label containing `", "`, so the answer does not depend on
 * the client's return order and stays unambiguous; the Other text is appended.
 * The shape (labels plus the Other text) follows the KAP endpoint's `other` /
 * `multi_with_other` answers; the order does not, because the client's array
 * order is not meaningful.
 */
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  EnumOption,
  ElicitationPropertySchema,
} from '@agentclientprotocol/sdk/unstable';
import type { QuestionAnswers, QuestionItem } from '@moonshot-ai/agent-core-v2';

/** A form elicitation request; the type the ACP schema accepts. */
export type QuestionFormRequest = Extract<CreateElicitationRequest, { mode: 'form' }>;

const OTHER_LABEL = 'Other';
const MULTI_OTHER_DESCRIPTION =
  'Type your own answer to add it to the selection above (optional).';
const SINGLE_OTHER_DESCRIPTION =
  'Type your own answer, or add a note to the option you choose (optional).';

function fieldKey(index: number): string {
  return `q${index}`;
}

function otherFieldKey(index: number): string {
  return `q${index}_other`;
}

/** A non-empty string, or undefined: an empty header/body is not a title. */
function present(value: string | undefined): string | undefined {
  return value === undefined || value.trim().length === 0 ? undefined : value;
}

/**
 * Join multi-select answers the way claude-code-acp does: an item containing
 * the separator (or a quote) is JSON-quoted, so one label cannot read as two.
 */
function joinMultiSelect(items: readonly string[]): string {
  return items
    .map((item) => (item.includes(', ') || item.includes('"') ? JSON.stringify(item) : item))
    .join(', ');
}

function enumOptions(question: QuestionItem): EnumOption[] {
  return question.options.map((option) => ({
    const: option.label,
    title: option.label,
    ...(present(option.description) === undefined ? {} : { description: option.description }),
  }));
}

/**
 * Render every question as one form. Nothing is marked required: the engine's
 * question tool can be answered with only some (or none) of its questions, and
 * the TUI offers Skip. A client that cannot submit a form with blanks can still
 * cancel it, which the engine reports as a dismissed question.
 */
export function questionFormRequest(
  sessionId: string,
  toolCallId: string,
  questions: readonly QuestionItem[],
): QuestionFormRequest {
  const first = questions[0];
  if (first === undefined) throw new Error('a question form needs at least one question');
  const single = questions.length === 1;
  const properties: Record<string, ElicitationPropertySchema> = {};

  questions.forEach((question, index) => {
    const header = present(question.header);
    const body = present(question.body);
    // The message carries the question text for every question, so a client
    // that renders only the message (or only a header as the field title) still
    // shows what is being asked. The field adds the header as a short label and
    // the body as the long description.
    const title = header ?? (single ? undefined : question.question);
    const description = body;
    const multi = question.multiSelect === true;
    const options = enumOptions(question);

    // A question with no options is free text: the plain type is valid, and
    // an empty oneOf/anyOf is not.
    properties[fieldKey(index)] = multi
      ? {
          type: 'array',
          ...(title === undefined ? {} : { title }),
          ...(description === undefined ? {} : { description }),
          items: options.length === 0 ? { type: 'string' } : { anyOf: options },
        }
      : {
          type: 'string',
          ...(title === undefined ? {} : { title }),
          ...(description === undefined ? {} : { description }),
          ...(options.length === 0 ? {} : { oneOf: options }),
        };
    // A question without options is already free text; a second box would be
    // redundant.
    if (options.length > 0) {
      properties[otherFieldKey(index)] = {
        type: 'string',
        title: present(question.otherLabel) ?? OTHER_LABEL,
        description:
          present(question.otherDescription) ??
          (multi ? MULTI_OTHER_DESCRIPTION : SINGLE_OTHER_DESCRIPTION),
      };
    }
  });

  return {
    sessionId,
    toolCallId,
    mode: 'form',
    message: single ? first.question : questions.map((question) => question.question).join('\n'),
    requestedSchema: { type: 'object', properties },
  };
}

function acceptedContent(response: CreateElicitationResponse): Record<string, unknown> | undefined {
  if (response.action !== 'accept') return undefined;
  const content: unknown = response.content;
  return content !== null && typeof content === 'object' && !Array.isArray(content)
    ? (content as Record<string, unknown>)
    : undefined;
}

/**
 * Map an accepted form to the engine's answers. A question with no answer is
 * omitted; when the form produced none at all the result is null, which the
 * engine reports as a dismissed question rather than an empty answer.
 */
export function questionAnswersFromElicitation(
  questions: readonly QuestionItem[],
  response: CreateElicitationResponse,
): QuestionAnswers | null {
  const content = acceptedContent(response);
  if (content === undefined) return null;
  const answers: QuestionAnswers = {};

  questions.forEach((question, index) => {
    const other = content[otherFieldKey(index)];
    const otherText = typeof other === 'string' ? present(other) : undefined;
    const value = content[fieldKey(index)];

    if (question.multiSelect === true) {
      const chosen = Array.isArray(value)
        ? value.filter(
            (item): item is string => typeof item === 'string' && present(item) !== undefined,
          )
        : [];
      // Option order first: the client's return order (often click order) must
      // not change the answer. Values that are not option labels (a client that
      // folds Other into the array) follow, then the Other field itself.
      const labels = question.options.map((option) => option.label);
      const picked = labels.filter((label) => chosen.includes(label));
      const extras = chosen.filter((item) => !labels.includes(item));
      const items = [
        ...picked,
        ...extras,
        ...(otherText === undefined ? [] : [otherText]),
      ].filter((item, index, all) => all.indexOf(item) === index);
      if (items.length > 0) answers[question.question] = joinMultiSelect(items);
      return;
    }

    const picked = typeof value === 'string' && present(value) !== undefined ? value : undefined;
    if (picked === undefined) {
      if (otherText !== undefined) answers[question.question] = otherText;
      return;
    }
    // Both fields filled: keep the choice and the note. The tool's own answers
    // are plain strings, so the note travels in the answer rather than being
    // lost.
    answers[question.question] =
      otherText === undefined ? picked : `${picked} (note: ${otherText})`;
  });

  return Object.keys(answers).length === 0 ? null : answers;
}
