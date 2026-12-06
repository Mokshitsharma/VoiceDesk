# Product requirements

Author: Mokshit Sharma

## Problem

Local businesses need calls answered and bookings taken. VoiceDesk is a real-time voice receptionist running in the browser.

## Target user

Local businesses, and their staff using the admin panel.

## Goals

- Hold a live voice conversation with barge-in.
- Take bookings through multi-turn name, phone and time collection.
- Answer FAQs per business.
- Show configuration, transcripts and bookings in an admin panel.

## Non-goals

TBD – needs owner input.

## Core features

- Browser audio over WebSocket with STT, dialogue and TTS providers.
- Per-business API keys; each request acts only on its own business.
- Booking flow with date parsing, business hours and slot checks.
- Admin panel for greeting, persona, FAQs, transcripts and bookings.
- Rate limits and per-IP and per-client call limits.

## User flow

1. A caller opens the demo and authenticates with a key.
2. The agent discloses AI and recording use.
3. The caller speaks; the agent replies and can be interrupted.
4. A booking is confirmed, and staff review it in the admin panel.

## Success criteria measurable from the repo

- `npm test` in `backend/` passes.
- `npm run coverage` meets its 80% line, 75% function and 70% branch thresholds.

## Open questions

- Real customers and production targets: TBD – needs owner input.
