import { useEffect, useState } from "react";
import { price, toNumber, txUrl, whole, type GuardStatus, type ReplayRecord, type Step } from "./record.ts";
import { useRollingNumber } from "./useRollingNumber.ts";

const STEP_MS = 3200;

const GUARD_SAYS: Record<GuardStatus, string> = {
  Ok: "Prices agree. Lending is open.",
  Degraded: "Prices disagree. No new loans.",
  Halted: "Price moved too far. Shut until a person checks.",
};

const ATTACKS = {
  open: ["open-borrow"],
  guarded: ["blend-refuses"],
  ballast: ["ballast-refuses", "ballast-refuses-again", "creep-refused"],
};

/** The last answer this lender gave the attacker, up to `index`. */
function verdict(steps: Step[], index: number, lane: keyof typeof ATTACKS): Step | undefined {
  const asks = ATTACKS[lane];
  return steps
    .slice(0, index + 1)
    .filter((s) => asks.includes(s.id))
    .at(-1);
}

function Lender({
  name,
  note,
  left,
  start,
  answer,
}: {
  name: string;
  note: string;
  left: string;
  start: number;
  answer?: Step;
}) {
  const now = toNumber(left);
  const shown = useRollingNumber(now);
  // Blend keeps the last dollar back, so an emptied pool still holds one.
  const empty = now <= 1;
  return (
    <section aria-label={name} className="flex flex-col bg-bg-raised">
      <header className="border-b border-line px-4 py-3 lg:min-h-[5rem] xl:min-h-0">
        <h2 className="text-sm font-bold uppercase tracking-[0.06em]">{name}</h2>
        <p className="mt-1 text-xs text-fg-dim">{note}</p>
      </header>
      <div className="px-4 pb-4 pt-6">
        <p className="text-xs text-fg-dim">USDC left to lend</p>
        <data
          value={now}
          className={`block text-[clamp(2.75rem,5.6vw,5.25rem)] font-bold leading-[0.95] tracking-[-0.05em] tabular-nums ${empty ? "text-accent" : ""}`}
        >
          {whole(shown)}
        </data>
        <div aria-hidden="true" className={`mt-4 h-3 ${empty ? "hazard" : "bg-line"}`}>
          {!empty && (
            <div className="level h-full bg-fg" style={{ transform: `scaleX(${Math.min(1, now / start)})` }} />
          )}
        </div>
      </div>
      <div className="mt-auto flex min-h-[4.5rem] flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-line px-4 py-3">
        {answer ? (
          <>
            <p key={answer.id} className="stamp text-sm">
              <strong
                className={`mr-3 inline-block border-2 px-2 py-0.5 text-base uppercase ${answer.outcome === "refused" ? "border-fg" : "border-accent text-accent"}`}
              >
                {answer.outcome === "refused" ? "Refused" : "Paid out"}
              </strong>
              <span className="text-fg-dim">The attacker asked for {answer.id === "creep-refused" ? "500" : "100,000"}.</span>
            </p>
            <a
              className="text-xs underline underline-offset-4 hover:text-fg-dim"
              href={txUrl(answer.hash)}
              target="_blank"
              rel="noreferrer"
            >
              See it on Stellar
            </a>
          </>
        ) : (
          <p className="text-sm text-fg-dim">The attacker has not asked yet.</p>
        )}
      </div>
    </section>
  );
}

/** Steps through the recorded run. Nothing is computed here: each frame is what the chain reported. */
export function Replay({ record }: { record: ReplayRecord }) {
  const { steps } = record;
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const last = steps.length - 1;
  const step = steps[index];
  const { after } = step;
  const pool = toNumber(record.amounts.pool);
  const faked = toNumber(after.marketPrice) > 2 * toNumber(record.amounts.honestPrice);

  useEffect(() => {
    if (!playing) return;
    if (index >= last) {
      setPlaying(false);
      return;
    }
    const timer = setTimeout(() => setIndex(index + 1), STEP_MS);
    return () => clearTimeout(timer);
  }, [playing, index, last]);

  const go = (next: number) => {
    setPlaying(false);
    setIndex(Math.max(0, Math.min(last, next)));
  };
  const toggle = () => {
    if (!playing && index >= last) setIndex(0);
    setPlaying(!playing);
  };

  const button =
    "border border-fg px-4 py-2.5 text-sm font-bold uppercase transition-colors active:translate-y-px disabled:border-line disabled:text-fg-dim disabled:cursor-not-allowed";

  return (
    <div className="border border-line">
      <div className="grid gap-px bg-line md:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-h-[6.5rem] bg-bg px-4 py-4" aria-live={playing ? "off" : "polite"}>
          <p className="text-xs text-fg-dim">
            Step {index + 1} of {steps.length}
          </p>
          <p className="mt-1 max-w-3xl text-lg font-bold leading-snug md:text-xl">{step.text}.</p>
        </div>
        <div className="flex items-center gap-2 bg-bg px-4 py-4">
          <button type="button" onClick={toggle} className={`${button} min-w-[7.5rem] bg-fg text-bg hover:bg-fg-dim`}>
            {playing ? "Pause" : index >= last ? "Replay" : "Play"}
          </button>
          <button type="button" onClick={() => go(index - 1)} disabled={index === 0} className={`${button} enabled:hover:bg-line`}>
            Back
          </button>
          <button type="button" onClick={() => go(index + 1)} disabled={index === last} className={`${button} enabled:hover:bg-line`}>
            Next
          </button>
        </div>
      </div>

      <ol className="grid grid-cols-10 gap-px border-y border-line bg-line lg:grid-cols-[repeat(20,minmax(0,1fr))]">
        {steps.map((s, i) => (
          <li key={s.id}>
            <button
              type="button"
              onClick={() => go(i)}
              aria-label={`Step ${i + 1}: ${s.text}`}
              aria-current={i === index ? "step" : undefined}
              className={`block h-6 w-full ${i === index ? "bg-fg" : i < index ? "bg-fg-dim/50" : "bg-bg hover:bg-line"}`}
            />
          </li>
        ))}
      </ol>

      <dl className="grid gap-px bg-line sm:grid-cols-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 bg-bg px-4 py-3">
          <dt className="text-xs text-fg-dim">Price in the thin market</dt>
          <dd className={`text-2xl font-bold tabular-nums ${faked ? "text-accent" : ""}`}>{price(after.marketPrice)}</dd>
        </div>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 bg-bg px-4 py-3">
          <dt className="text-xs text-fg-dim">Price Ballast is willing to use</dt>
          <dd className="text-2xl font-bold tabular-nums">{price(after.guardPrice)}</dd>
          <dd className={`w-full text-xs ${after.guardStatus === "Ok" ? "text-ok" : "text-fg"}`}>
            {GUARD_SAYS[after.guardStatus]}
          </dd>
        </div>
      </dl>

      <div className="grid gap-px border-t border-line bg-line lg:grid-cols-3">
        <Lender
          name="Blend pool, one price"
          note="Real Blend code. Reads its price from the thin market."
          left={after.openUsdc}
          start={pool}
          answer={verdict(steps, index, "open")}
        />
        <Lender
          name="Blend pool, asking Ballast"
          note="Same code and settings. Reads Ballast's price check."
          left={after.guardedUsdc}
          start={pool + 1_000}
          answer={verdict(steps, index, "guarded")}
        />
        <Lender
          name="Ballast"
          note="Our own lender. Needs a second source to agree."
          left={after.ballastUsdc}
          start={pool + 1_000}
          answer={verdict(steps, index, "ballast")}
        />
      </div>
    </div>
  );
}
