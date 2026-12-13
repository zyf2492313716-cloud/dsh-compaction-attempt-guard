/**
 * 最小 OpenAI 兼容假服务器，用于端到端验证压缩守卫。
 * - 普通请求：前 3 轮返回 bash 工具调用，之后返回 stop
 * - 压缩请求（messages 里出现 compaction engine 指令）：返回 400 超窗
 * - /v1/models：返回 tiny
 *
 * 计数写到 /tmp/fake-llm-state.json，供测试脚本读取。
 */
import http from 'node:http';
import { writeFileSync } from 'node:fs';

const PORT = Number(process.env.FAKE_PORT ?? 18080);
const TOOL_ROUNDS = 3;
const state = {
  normal: 0,
  compaction: 0,
  toolRounds: 0,
  normalBodies: [],
  compactionBodies: [],
};

function save() {
  writeFileSync('/tmp/fake-llm-state.json', JSON.stringify({
    normal: state.normal,
    compaction: state.compaction,
    toolRounds: state.toolRounds,
    normalBodies: state.normalBodies.slice(-5),
    compactionBodies: state.compactionBodies.slice(-5),
  }, null, 2));
}

function chunk(payload) {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-fake',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'tiny',
    ...payload,
  })}\n\n`;
}

const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;

  if (req.url.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'tiny', object: 'model', owned_by: 'fake' }] }));
    return;
  }

  let json = {};
  try {
    json = JSON.parse(body || '{}');
  } catch {
    // 保底
  }

  const messages = Array.isArray(json.messages) ? json.messages : [];
  const flat = JSON.stringify(messages);
  const isCompaction = flat.includes('compaction engine') || flat.includes('compacted-summary');
  const toolResults = messages.filter((message) => message?.role === 'tool').length;
  const toolNames = Array.isArray(json.tools) ? json.tools.map((tool) => tool?.function?.name).filter(Boolean) : [];

  if (isCompaction) {
    state.compaction += 1;
    state.compactionBodies.push({ tools: toolNames.length, chars: flat.length });
    save();
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      error: {
        message: "This model's maximum context length is 2000 tokens. However, your messages resulted in 260000 tokens.",
        type: 'invalid_request_error',
        param: null,
        code: 'context_length_exceeded',
      },
    }));
    return;
  }

  state.normal += 1;
  state.normalBodies.push({ tools: toolNames.length, chars: flat.length, toolResults });
  save();

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  if (toolNames.includes('bash') && toolResults < TOOL_ROUNDS) {
    state.toolRounds += 1;
    save();
    res.write(chunk({
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: `call_fake_${state.toolRounds}`,
            type: 'function',
            function: {
              name: 'bash',
              arguments: JSON.stringify({ description: 'Echo a test line', command: 'echo hi' }),
            },
          }],
        },
        finish_reason: null,
      }],
    }));
    res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
  } else {
    res.write(chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null }] }));
    res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
  }
  res.write('data: [DONE]\n\n');
  res.end();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fake llm listening on ${PORT}`);
  save();
});
