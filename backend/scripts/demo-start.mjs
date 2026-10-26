#!/usr/bin/env node
/**
 * Public demo entry point (Hugging Face Space): `npm run start:demo`.
 *
 * - No MONGODB_URI → starts an in-memory MongoDB (wiped on restart).
 * - Creates or refreshes a "Demo Clinic" business with a sample FAQ, so a visitor
 *   can call it straight away.
 * - Sets DEMO_MODE=true and DEMO_API_KEY, so GET /demo-config hands the demo key to
 *   the page. Per-IP and per-client call caps in .env still apply.
 * - Then boots the normal server (src/index.js).
 */
import mongoose from 'mongoose';

if (!process.env.MONGODB_URI) {
  const { MongoMemoryServer } = await import('mongodb-memory-server');
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri('voicedesk');
  console.log('[demo] in-memory MongoDB at', process.env.MONGODB_URI);
  const stop = () => mongod.stop().catch(() => {});
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const { Client } = await import('../src/models/Client.js');

await mongoose.connect(process.env.MONGODB_URI);
const demo = await Client.findOneAndUpdate(
  { businessName: 'Demo Clinic' },
  {
    $setOnInsert: { businessName: 'Demo Clinic', industry: 'healthcare' },
    $set: {
      'config.greeting': 'Hi, thanks for calling Demo Clinic. How can I help you today?',
      'config.faqKnowledgeBase': [
        { question: 'What are your opening hours?', answer: 'We are open Monday to Friday, 9 AM to 6 PM.' },
        { question: 'Where are you located?', answer: 'We are at 12 MG Road, Indore, next to the City Mall.' },
        { question: 'How much is a consultation?', answer: 'A general consultation is 500 rupees.' },
        { question: 'Do you take walk-ins?', answer: 'Yes, but booking an appointment avoids waiting.' },
      ],
    },
  },
  { upsert: true, new: true },
);
await mongoose.disconnect();

process.env.DEMO_MODE = 'true';
process.env.DEMO_API_KEY = demo.apiKey;
console.log('[demo] Demo Clinic ready');

await import('../src/index.js');
