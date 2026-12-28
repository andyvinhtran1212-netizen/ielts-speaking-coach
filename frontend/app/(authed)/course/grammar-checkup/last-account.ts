'use client';

// The account this visit last opened the check-up for. The page switch owns it
// because it remounts the page when another account signs in (BL-08): the new
// page must still know that a session id in the URL belongs to someone else.
import { createContext, type RefObject } from 'react';

export const LastCheckupAccount = createContext<RefObject<string> | null>(null);
