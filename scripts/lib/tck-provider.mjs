/**
 * A fake OpenAI-compatible provider for the ACP TCK run.
 *
 * The TCK spawns a fresh agent per test, so one long-lived server answers
 * every request. The prompt text decides the stream:
 *   - containing TCK_SLOW_STREAM: a slow stream that stays in flight until
 *     the agent cancels it (the cancellation tests)
 *   - otherwise: two quick chunks and a stop
 * Non-streamed requests (session titles) get a short plain answer.
 */
import { createServer } from 'node:http';

function contentText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n');
  }
  return '';
}

/** Start the provider on an ephemeral port; resolves with its base URL and close(). */
export async function startTckProvider() {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      if (!(request.url ?? '').endsWith('/chat/completions')) {
        response.writeHead(404).end();
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = undefined;
      }
      const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
      const prompt = messages
        .filter((message) => message?.role === 'user')
        .map((message) => contentText(message))
        .join('\n');
      const stream = parsed?.stream !== false;

      if (!stream) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-tck-title',
            object: 'chat.completion',
            choices: [
              { index: 0, message: { role: 'assistant', content: 'A short title' }, finish_reason: 'stop' },
            ],
          }),
        );
        return;
      }

      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      let closed = false;
      response.on('close', () => {
        closed = true;
      });
      const send = (delta, finishReason = null) => {
        if (closed) return;
        response.write(
          'data: ' +
            JSON.stringify({
              id: 'chatcmpl-tck',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: 'fake-model',
              choices: [{ index: 0, delta, finish_reason: finishReason }],
            }) +
            '\n\n',
        );
      };
      send({ role: 'assistant', content: '' });

      if (prompt.includes('TCK_SLOW_STREAM')) {
        let sent = 0;
        const timer = setInterval(() => {
          if (closed || sent >= 200) {
            clearInterval(timer);
            if (!closed) {
              send({}, 'stop');
              response.write('data: [DONE]\n\n');
              response.end();
            }
            return;
          }
          send({ content: 'slow streaming chunk ' + sent + '\n' });
          sent += 1;
        }, 700);
        return;
      }

      send({ content: 'Hello from the fake model. ' });
      setTimeout(() => {
        if (closed) return;
        send({ content: 'The turn is complete.' });
        send({}, 'stop');
        response.write('data: [DONE]\n\n');
        response.end();
      }, 20);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: 'http://127.0.0.1:' + port + '/v1',
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
