# Architecture

Author: Mokshit Sharma

```mermaid
flowchart LR
    Browser[frontend: call page and admin] -- x-api-key --> API[backend/src/api/clients.js]
    Browser -- WebSocket /call/connect --> WS[backend/src/ws]
    WS --> STT[services/stt]
    WS --> Dialogue[services/dialogue]
    Dialogue --> Booking[services/booking]
    WS --> TTS[services/tts]
    API --> Mongo[(MongoDB)]
    Booking --> Mongo
    WS --> Redis[(Redis)]
```

## Data flow

The browser sends mic audio over WebSocket. Speech becomes text, the dialogue provider chooses a reply or booking step, and speech returns as binary audio. Interruptions stop playback.

## Deployment shape

One backend container that also serves `frontend/`, plus MongoDB and Redis. See DEPLOYMENT.md. Redis use beyond the configured `REDIS_URL` was not traced in this review.
