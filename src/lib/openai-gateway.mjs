export function openaiErrorResponse(status, message, code, type) {
  const errType =
    type ||
    (status >= 500 ? 'server_error' : 'invalid_request_error');
  return new Response(
    JSON.stringify({
      error: {
        message: String(message || 'error'),
        type: errType,
        code: code || null,
      },
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}
