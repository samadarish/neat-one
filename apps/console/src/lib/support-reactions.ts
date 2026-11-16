import type { SupportMessage, SupportQuotedMessage, SupportReaction, SupportReactionEmoji, SupportSender } from '@kineticrouter/portal-contract';

/** The fixed reaction set, in picker order. The server stores only the key. */
export const SUPPORT_REACTIONS: ReadonlyArray<{ emoji: SupportReactionEmoji; symbol: string; label: string }> = [
  { emoji: 'thumbs_up', symbol: '👍', label: 'Sounds good' },
  { emoji: 'thumbs_down', symbol: '👎', label: 'Not helpful' },
  { emoji: 'check', symbol: '✅', label: 'Done' },
  { emoji: 'cross', symbol: '❌', label: 'No' },
  { emoji: 'bulb', symbol: '💡', label: 'Good idea' },
  { emoji: 'handshake', symbol: '🤝', label: 'Thank you' },
];
const byEmoji = new Map(SUPPORT_REACTIONS.map(item => [item.emoji, item]));
export function supportReaction(emoji: SupportReactionEmoji) { return byEmoji.get(emoji)!; }

/** One entry per emoji, in the order each was first added, with the sides that chose it. */
export function groupSupportReactions(reactions: SupportReaction[] = []) {
  const groups = new Map<SupportReactionEmoji, SupportSender[]>();
  for (const reaction of reactions) {
    if (!byEmoji.has(reaction.emoji)) continue;
    const senders = groups.get(reaction.emoji) ?? [];
    if (!senders.includes(reaction.sender)) senders.push(reaction.sender);
    groups.set(reaction.emoji, senders);
  }
  return [...groups].map(([emoji, senders]) => ({ emoji, senders }));
}

/** The reaction list after one side sets one emoji on or off. */
export function setSupportReaction(reactions: SupportReaction[] = [], emoji: SupportReactionEmoji, sender: SupportSender, active: boolean): SupportReaction[] {
  const without = reactions.filter(reaction => reaction.emoji !== emoji || reaction.sender !== sender);
  return active ? [...without, { emoji, sender }] : without;
}

export function withSupportReactions(message: SupportMessage, reactions: SupportReaction[]): SupportMessage {
  const { reactions: _previous, ...rest } = message;
  return reactions.length ? { ...rest, reactions } : rest;
}

/** The same shortened copy the server stores with a reply, for the composer preview. */
export function quoteSupportMessage(message: SupportMessage): SupportQuotedMessage {
  return {
    id: message.id, sequence: message.sequence, sender: message.sender, body: message.body.slice(0, 280),
    ...(message.image ? { image: message.image } : {}), ...(message.kind === 'welcome' ? { kind: 'welcome' as const } : {}),
  };
}

export function isSupportQuote(value: unknown): value is SupportQuotedMessage {
  const quote = value as SupportQuotedMessage | null;
  return Boolean(quote) && typeof quote!.id === 'string' && typeof quote!.body === 'string' && Number.isSafeInteger(quote!.sequence)
    && (quote!.sender === 'admin' || quote!.sender === 'customer');
}
