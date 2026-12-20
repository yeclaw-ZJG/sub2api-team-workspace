export function contextFromCheckpoint(messages, checkpoint, model) {
  const fullContext = Array.isArray(messages) ? messages : [];
  if (
    !checkpoint
    || checkpoint.model !== model
    || checkpoint.item?.type !== "compaction"
    || typeof checkpoint.throughMessageId !== "string"
  ) {
    return { messages: fullContext, compaction: null };
  }

  const boundary = fullContext.findIndex((message) => message?.id === checkpoint.throughMessageId);
  if (boundary < 0) return { messages: fullContext, compaction: null };
  return {
    messages: fullContext.slice(boundary + 1),
    compaction: checkpoint.item,
  };
}
