'use strict';
const { buildChatPayload, invokeChatCompletionWire } = require('../openai-compatible');
const { encodeUserContent } = require('./common');

function encodeMessages(messages, sizingOnly = false) {
  return messages.map(message => ({ role: message.role, content: message.role === 'user' && Array.isArray(message.content) ? encodeUserContent(message.content, 'openai-chat-completions', sizingOnly) : message.content,
    ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
    ...(message.toolCalls?.length ? { tool_calls: message.toolCalls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.argumentsJson } })) } : {}),
  }));
}
function buildRequestBody({ binding, messages, tools, request, sizingOnly = false }) {
  const body = buildChatPayload(binding.model, encodeMessages(messages, sizingOnly), {
    defaultTemperature: false, temperature: request.temperature,
    stop: request.stop, maxTokens: request.maxOutputTokens,
    maxTokenField: binding.request.chatTokenLimitField || 'max_tokens',
    stream: request.stream, includeUsage: request.includeUsage,
    ...(tools.length ? { tools: tools.map(tool => ({ type: 'function', function: tool })) } : {}),
  });
  body.stream = request.stream; return body;
}
async function invoke(options) {
  const { headers, url, context, fetchFn, onAttempt } = options;
  const body = buildRequestBody(options);
  return invokeChatCompletionWire({ body, url, headers, context, fetchFn, onAttempt, strict: true });
}
module.exports = { invoke, encodeMessages, buildRequestBody };
