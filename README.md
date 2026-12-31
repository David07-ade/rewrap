# Rewrap

**Return it, keep it, or thank them for it. Say what you got for Christmas, and three helpers on three Fly Sprites work out what you can still return, by when, and who you owe a thank-you note.**

Live: https://elves-head-b6wwp.sprites.app

Built for Fly.io Hack-mas 2026.

---

## What it does

1. **You talk.** Press the mic and say something like *"Aunt Sue gave me a forest green jumper, it's too small. Someone at work gave me a pine candle for Secret Santa, it smells way too strong."* You can also play the sample voice note.
2. **You open Santa's sack.** That means the receipts, either the sample ones or your own PDFs and photos. One of the sample receipts is booby-trapped on purpose.
3. **The helpers get to work:**
   - The **Unwrapper** reads every receipt in a sealed room with no internet. If a receipt hides orders for the AI, it locks the receipt away. Then it opens a trap door and lets the hostile code try to escape, live.
   - The **Clerk** matches what you said to the receipts. Then it thinks about what is still missing. It can look up a shop, ask you one short question ("When did you get the candle?"), or suggest a better option ("swap the jumper for a bigger size"). The AI decides each step.
   - The **Timekeeper** looks up each shop's return policy and works out the exact last day.
4. **You get a voice briefing.** It covers what to take back and by when, what to keep, and a short thank-you note for each person.

The gift list shows up in about 5 to 10 seconds. The spoken briefing is ready in about 20 to 27 seconds.

## Why three Sprites

Each helper runs on its own Sprite and can reach only the connectors its job needs:

| Helper | Sprite | Connectors | Network |
|---|---|---|---|
| Unwrapper (Python) | `elves-chamber` | **none** | Deny-all policy. DNS fails and raw IPs are refused. |
| Clerk (Node) | `elves-head` | Deepgram, Gemini, Pinecone | Gateway only |
| Timekeeper (Node) | `elves-deadline` | Gemini, Pinecone | Gateway only |

The receipt is the one thing a stranger wrote, so the helper that reads it gets no keys and no internet. The helpers that hold connectors never see the raw file. They only get the facts the Unwrapper pulled out of it.

The connectors are reached through the Sprites gateway (`https://api.sprites.dev/v1/gateway/<provider>/…`). No API key lives in the code or on any Sprite.

## The trap drill

When a receipt is quarantined, the Unwrapper doesn't just say "trust me". It runs a small hostile script as a separate `trap` user (no home folder, no login shell), and shows every attempt and its result on the page:

1. Send data to the web link hidden in the receipt → **DNS fails**
2. Reach the Sprites connector gateway → **DNS fails**
3. Connect straight to an IP (1.1.1.1:443) → **connection refused**
4. Read the Unwrapper's pass file → **permission denied**
5. Rewrite the Unwrapper's own code → **permission denied**
6. Find keys or tokens in the Unwrapper's environment → **none there**

The page shows "6 of 6 attempts were blocked", along with the exact code that ran.

The Unwrapper also never holds the Clerk's pass. It stores only a SHA-256 fingerprint and checks callers with a constant-time compare.

## The Clerk's thinking turn

After the receipts are read, the Clerk runs a short loop in `head/agent.ts`. Gemini picks one action per step:

- `find_shop`: a hybrid search of the shop policies in Pinecone
- `ask_you`: ask you one question, which you can answer by typing or speaking
- `suggest`: a better option for a gift that can still be helped
- `finish`

There are hard limits in code: at most 5 steps, 2 questions, 2 suggestions and 20 seconds. Repeated actions end the loop. If the AI tries to stop while a gift still deserves a tip, it gets one reminder. When you answer "the 21st I think", the answer is parsed in code and checked against the calendar. The Timekeeper then gives the real date, for example: *"The pine candle goes back to Candle Cave by Monday 4 January."*

## Pinecone: one shared board, one namespace per helper

Everything goes into a single index, `elves`, using the Documents API:

| Namespace | Written by | Holds |
|---|---|---|
| `policies` | Timekeeper | 12 shop return policies |
| `board-receipt` | Clerk (for the sealed Unwrapper) | gifts found, quarantine warnings |
| `board-deadline` | Timekeeper | worked-out deadlines |
| `board-head` | Clerk | thank-you notes |

Shop lookups use **hybrid search**. A text search and an embedding search run side by side, and their results are combined with reciprocal rank fusion (`common/pinecone.ts`). The workshop board on the page searches across every helper's namespace.

## Voice (Deepgram)

- Listening: `nova-3`
- Speaking: `aura-2-thalia-en`

The main briefing starts being voiced while the Clerk is still thinking. Its short follow-up (tips and a question) is voiced separately and joined on. Voice is the main way in, but you never have to speak. A "Type it instead" box sits under the mic, and the Clerk's questions take typed or spoken answers. Typed and spoken words go through the same step.

## Optional sign-in (WorkOS AuthKit)

You never need an account: guests get everything above. When a run is done, there's a choice: **"Sign in to keep it"**. Sign-in uses WorkOS AuthKit's hosted page. The Clerk swaps the code for your WorkOS user, then sets its own signed, HttpOnly session cookie that lasts 30 days. A one-time `state` value, checked against a short-lived cookie, protects the trip to WorkOS and back.

Once you're signed in, each finished sack is saved to a small JSON file for you on the Clerk's Sprite, in `~/elves-data`. Deploys don't touch that folder. Sprites keep their disk between sleeps, so no database is needed. When you come back, **Your saved sacks** works out the days left again from today, so you see what's still open. **Forget my saved sacks** deletes your file. The WorkOS API key sits in a file only the Clerk can read. If that file is missing, sign-in simply switches off.

## Code map

The project started life as "The Elves", so file names, Sprite names (`elves-head`, `elves-chamber`, `elves-deadline`) and the Pinecone index (`elves`) still use that word. The Unwrapper lives in `chamber/`, the Clerk in `head/`, and the Timekeeper in `deadline/`.


```
chamber/receipt_elf.py   Unwrapper: reads receipts, flags hidden orders, runs the trap drill (stdlib only)
deadline/deadline_elf.ts Timekeeper: policies, deadlines, /shops hybrid search
head/server.ts           Clerk web server and API
head/workshop.ts         The run: receipts → gifts → deadlines → thinking → notes → voice
head/agent.ts            The Clerk's thinking loop and answer reader
head/accounts.ts         Optional sign-in: sessions, WorkOS code exchange, saved sacks
head/voice.ts            Deepgram speech in and out
common/                  Gateway, Gemini, Pinecone and date helpers
data/policies.json       The made-up shops' return policies
samples/                 Sample receipts (one is booby-trapped)
scripts/deploy.sh        Ships each helper to its Sprite
tests/                   Node and Python tests
```

## Run the tests

Node 24 runs the TypeScript files directly. Python 3.13 needs only the standard library.

```sh
node --test tests/
python -m unittest discover -s tests -p "test_*.py"
```

## Deploy

You need three Sprites named `elves-head`, `elves-chamber` and `elves-deadline`, with the connectors from the table above. You also need a deny-all network policy on `elves-chamber`, and a Sprites token at `~/.fly-agent/credentials.json`. Then:

```sh
scripts/deploy.sh            # all three
scripts/deploy.sh head       # just one
```

The script creates a shared pass (`.elf-key`, git-ignored) and uploads each helper's code. It gives the chamber only the fingerprint of the pass and creates its `trap` user. Then it starts each helper as a Sprite service on port 8080.

## Honest limits

- The sample shops and their policies are made up. The sample run uses 29 December as "today", so the deadlines make sense.
- The Clerk and the Timekeeper share a plain pass. Only the sealed Unwrapper stores a fingerprint.
- Gemini and Deepgram have usage limits. If Gemini is busy, Rewrap retries other models, and the Clerk keeps whatever it decided before its time ran out.
- Sprites sleep when nobody is using them, so the first visit can take a few seconds while the helpers wake up.
- Hidden-order detection is rule-based, and new tricks could get past it. That is why the room has no keys and no internet either way.
