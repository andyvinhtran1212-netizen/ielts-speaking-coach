'use client';

// The account signed in right now, owned by the page switch. When another
// account signs in, the switch REMOUNTS the page, so the behaviour that is
// being torn down never renders with the new account: without this ref it would
// take the switch for "leaving the page" and flush the old account's answers
// with the new account's token (PC-J353/PC-J362).
import { createContext, type RefObject } from 'react';

export const LiveCourseAccount = createContext<RefObject<string | null> | null>(null);
