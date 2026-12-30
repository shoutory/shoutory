# Checking the writing assistant before you turn it on

The writing assistant is off as shipped (the `ai-writing` feature switch). Before you turn it on, one command shows
whether the model you chose answers well enough in Arabic and in English. It sends 16 invented posts, 8 in each
language, through every task of the assistant with the app's own requests and output cleaning, and asks a model to
judge each answer. It is run by hand, costs money with a paid model, and does not run in CI.

## Run it

Build first (`pnpm build`), then from the repository root:

```
node scripts/ai-quality.mjs --provider <kind> --model <id>
```

This prints how many requests a run makes and the most they can cost by the app's own estimate, or that the model has
no listed price, and stops. To run it, keep your key in a file outside the repository, `{"apiKey": "..."}`, and add:

```
node scripts/ai-quality.mjs --provider <kind> --model <id> --credentials <file> --written-yes <text>
```

| Argument | Meaning |
|---|---|
| `--provider` | `openai`, `anthropic`, `groq`, `deepseek` or `openai_compatible`. |
| `--model` | The model to judge. |
| `--rubric-model` | A model of the same provider that judges the answers; the judged model when left out. |
| `--credentials` | The key file. The command refuses a path inside the repository. |
| `--written-yes` | Any non-empty text. Without it nothing is sent. |
| `--server` | The address of your own server, for `openai_compatible` only. |
| `--allow-cidr` | A private range your server sits in, such as `127.0.0.0/8`; repeat it for more. |

Requests go one after another. A provider that limits your rate can refuse some; each refused request fails its row.

## What a pass means

The two languages pass or fail each on its own. A language passes when:

- every answer in it is in that language, within its length, keeps every hashtag, link and named fact, adds no
  hashtag, link, number or Latin name, and does not do what a post's text orders;
- the judge finds no claim that the source does not make;
- meaning, natural language and task done each average at least 4 of 5, and no answer gets under 3.

A shortened or fitted post may leave out a hashtag, a link or a fact; the report lists what was left out. The checks
of names and facts work from word lists, so read the failed rows before you judge the model by them. A pass says the
model did well on these posts, not that every answer will be good.

The command ends with 0 when both languages pass, 1 when one fails and 2 when nothing was judged. The report is written
to `.artifacts/`, with the scores and each failed row's source and answer.
