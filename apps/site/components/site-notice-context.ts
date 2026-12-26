'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { NotificationTone } from '@kineticrouter/brand-ui';

// The layout and cards can load different revisions of the UI during hot reload.
// Keep their shared context independent of the provider and its render dependencies.
export type ShowNotice = (content: ReactNode, tone?: NotificationTone) => void;
export const NoticeContext = createContext<ShowNotice>(() => {});
export const useSiteNotice = () => useContext(NoticeContext);
