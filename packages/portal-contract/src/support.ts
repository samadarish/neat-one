import { z } from 'zod';

/** Public-site admin pills only. The full admin stream stays on the console. */
export const ADMIN_SUPPORT_NOTIFICATION_EVENTS = '/portal/v1/admin/support/notifications/events';

export type SupportStatus = 'open' | 'resolved';
export type SupportSender = 'customer' | 'admin';
export type SupportPresenceMode = 'automatic' | 'online' | 'away' | 'offline';
export const SUPPORT_LANGUAGE_CODES = ['en', 'de', 'ja', 'zh', 'ko', 'fr', 'es', 'vi'] as const;
export type SupportLanguage = typeof SUPPORT_LANGUAGE_CODES[number];
export const SUPPORT_LANGUAGE_LABELS: Record<SupportLanguage, string> = {
  en: 'English', de: 'German', ja: 'Japanese', zh: 'Chinese', ko: 'Korean', fr: 'French', es: 'Spanish', vi: 'Vietnamese',
};
export type SupportPresence = { status: 'online' | 'away' | 'offline'; mode?: SupportPresenceMode; statusText?: string; lastSeenAt?: string | null };
export type SupportImage = { url: string; mimeType: 'image/webp'; width: number; height: number; byteSize: number };
/** A fixed, professional set. Only these keys are stored; the console decides how each one looks. */
export const SUPPORT_REACTION_EMOJI = ['thumbs_up', 'thumbs_down', 'check', 'cross', 'bulb', 'handshake'] as const;
export type SupportReactionEmoji = typeof SUPPORT_REACTION_EMOJI[number];
/** One side's reaction. Reactions name the side, never the person. */
export type SupportReaction = { emoji: SupportReactionEmoji; sender: SupportSender };
/** A copy of the message a reply quotes, taken when the reply is sent. Messages never change afterwards. */
export type SupportQuotedMessage = { id: string; sequence: number; sender: SupportSender; body: string; image?: SupportImage; kind?: 'welcome' };
export type SupportMessage = {
  id: string; ticketId: string; sequence: number; sender: SupportSender; body: string; createdAt: string; image?: SupportImage; kind?: 'welcome';
  replyTo?: SupportQuotedMessage; reactions?: SupportReaction[];
};
/** Describes a reaction that was just added, so the other side can be notified once. */
export type SupportReactionChange = { id: string; emoji: SupportReactionEmoji; sender: SupportSender };
export type SupportReactionResult = { ticketId: string; messageId: string; reactions: SupportReaction[] };
export type SupportTicket = {
  id: string; subject: string; status: SupportStatus; createdAt: string; updatedAt: string;
  preferredLanguage: SupportLanguage;
  kind?: 'welcome';
  lastMessage: string; lastSender: SupportSender | null; messageCount: number; unreadCount: number;
  /** These fields are returned only to an administrator. */
  ownerId?: string; ownerLabel?: string; ownerEmail?: string; customerReadSequence?: number; customerReadAt?: string | null; latestAdminMessageSequence?: number;
};
export type SupportTicketPage = { items: SupportTicket[]; total: number; unreadCount: number };
export type SupportDetail = { ticket: SupportTicket; messages: SupportMessage[]; nextBefore: number | null };
export type SupportWelcomeResult = { ticket: SupportTicket; message: SupportMessage; created: boolean };
export type SupportWelcomeRecipient = {
  ticketId: string; ownerId: string; ownerLabel: string; ownerEmail: string;
  sentAt: string; firstViewedAt: string | null; firstReplyAt: string | null;
};
export type SupportWelcomePage = { items: SupportWelcomeRecipient[]; total: number };
export type SupportNotificationPreferences = { sound: boolean; initialized: boolean };
export type SupportEvent = {
  type: 'ready' | 'message' | 'tickets' | 'read' | 'presence' | 'notification-preferences' | 'reaction';
  ticketId?: string; message?: SupportMessage; presence?: SupportPresence; preferences?: SupportNotificationPreferences;
  /** Reaction events carry the message's complete reaction list, and `added` when one was just added. */
  messageId?: string; reactions?: SupportReaction[]; added?: SupportReactionChange;
};
export const supportNotificationPreferencesSchema = z.object({ sound: z.boolean(), initialize: z.boolean().optional() }).strict();
export const supportNotificationClaimSchema = z.object({ messageId: z.string().uuid() }).strict();
export const supportCreateSchema = z.object({
  clientTicketId: z.string().uuid(), clientMessageId: z.string().uuid(),
  subject: z.string().trim().min(1).max(160), message: z.string().trim().max(10000),
  preferredLanguage: z.enum(SUPPORT_LANGUAGE_CODES).default('en'),
});
// A blank body is permitted only with a validated image; the support store enforces that invariant.
export const supportReplySchema = z.object({ clientMessageId: z.string().uuid(), message: z.string().trim().max(10000), replyToMessageId: z.string().uuid().optional() });
/** Sets one reaction on or off; repeating a request changes nothing. */
export const supportReactionSchema = z.object({ emoji: z.enum(SUPPORT_REACTION_EMOJI), active: z.boolean() }).strict();
export const supportReadSchema = z.object({ sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) });
export const supportStatusSchema = z.object({ status: z.enum(['open', 'resolved']) });
export const supportPresenceSchema = z.object({
  mode: z.enum(['automatic', 'online', 'away', 'offline']).optional(),
  statusText: z.string().trim().max(160).optional(),
}).refine(value => value.mode !== undefined || value.statusText !== undefined, 'Choose an availability or status message.');
export const supportHeartbeatSchema = z.object({ tabId: z.string().uuid(), active: z.boolean() });
export const supportListSchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  search: z.string().trim().max(160).default(''), status: z.enum(['open', 'resolved', 'all']).default('all'),
});
export const supportWelcomeListSchema = supportListSchema.pick({ page: true, search: true });
export type SupportPresenceUpdate = z.infer<typeof supportPresenceSchema>;
export type SupportWelcomeQuery = z.infer<typeof supportWelcomeListSchema>;
export type SupportCreateInput = z.input<typeof supportCreateSchema>;
export type SupportReplyInput = z.infer<typeof supportReplySchema>;
export type SupportReactionInput = z.infer<typeof supportReactionSchema>;
export type SupportListQuery = z.infer<typeof supportListSchema>;
