import { Replay } from "./Replay.tsx";
import { contractUrl, short, toNumber, txUrl, whole, type Outcome, type ReplayRecord } from "./record.ts";

const REPO = "https://github.com/DevTobis/ballast";
const HALBORN = "https://www.halborn.com/blog/post/explained-the-yieldblox-hack-february-2026";

const OUTCOME_CLASS: Record<Outcome, string> = {
  paid: "text-fg",
  refused: "font-bold text-fg",
  traded: "text-fg-dim",
  noted: "text-fg-dim",
};

const link = "underline underline-offset-4 hover:text-fg-dim";
const heading = "text-balance text-[clamp(1.75rem,4vw,3rem)] font-bold uppercase leading-[0.95] tracking-[-0.04em]";

export function App({ record }: { record: ReplayRecord }) {
  const shares = toNumber(record.amounts.pledgedShares);
  const worth = shares * toNumber(record.amounts.honestPrice);
  const day = new Date(record.startedAt).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  const contracts: [string, string][] = [
    ["Ballast price check", record.contracts.priceGuard],
    ["Ballast credit line", record.contracts.creditLine],
    ["Ballast collateral vault", record.contracts.pledgeVault],
    ["Blend pool, one price", record.contracts.openPool],
    ["Blend pool, asking Ballast", record.contracts.guardedPool],
    ["Thin market", record.contracts.thinMarket],
  ];

  return (
    <div className="mx-auto max-w-[1400px] px-4 md:px-8">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-4 text-sm">
        <p>
          <strong className="uppercase">Second Source</strong> <span className="text-fg-dim">by Ballast</span>
        </p>
        <a className={link} href={REPO} target="_blank" rel="noreferrer">
          Code on GitHub
        </a>
      </header>

      <main>
        <div className="grid grid-cols-1 items-end gap-x-10 gap-y-6 py-10 md:py-14 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          <h1 className="text-[clamp(2.5rem,7.2vw,6.5rem)] font-bold uppercase leading-[0.88] tracking-[-0.055em]">
            One fake price.
            <br />
            Three lenders.
          </h1>
          <p className="max-w-[46ch] text-base leading-relaxed text-fg-dim">
            In February 2026 somebody faked one price on Stellar and{" "}
            <a className={`text-fg ${link}`} href={HALBORN} target="_blank" rel="noreferrer">
              borrowed about $10.2 million
            </a>{" "}
            against it. We ran that kind of attack on testnet against three lenders, two of them running the drained pool's own code. Same attacker, same
            collateral, same request. Press play.
          </p>
        </div>

        <Replay record={record} />

        <section className="grid grid-cols-1 gap-x-10 gap-y-6 py-16 md:py-24 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <h2 className={heading}>Why Ballast said no</h2>
          <div className="grid gap-px border border-line bg-line sm:grid-cols-2">
            <div className="bg-bg p-5">
              <h3 className="font-bold">One source lies</h3>
              <p className="mt-2 text-sm leading-relaxed text-fg-dim">
                The market says $106. The fund says $1.06. Ballast lends nothing until they agree again.
              </p>
            </div>
            <div className="bg-bg p-5">
              <h3 className="font-bold">Both sources lie</h3>
              <p className="mt-2 text-sm leading-relaxed text-fg-dim">
                Even with the fund's stolen key, a hundredfold jump is not believed. Lending shuts until a person reopens
                it, even after prices look normal.
              </p>
            </div>
            <div className="bg-bg p-5">
              <h3 className="font-bold">The lie grows slowly</h3>
              <p className="mt-2 text-sm leading-relaxed text-fg-dim">
                Small steps add up. More than 1% in a day shuts lending. Staying under that, our tests put the attacker 42
                days away from a profit, holding both sources the whole time.
              </p>
            </div>
            <div className="bg-bg p-5">
              <h3 className="font-bold">Honest people can leave</h3>
              <p className="mt-2 text-sm leading-relaxed text-fg-dim">
                Paying back always works, even in the middle of the attack. Only new loans stop.
              </p>
            </div>
          </div>
        </section>

        <section className="grid grid-cols-1 gap-x-10 gap-y-6 border-t border-line py-16 md:py-24 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <h2 className={heading}>On the real night</h2>
          <div>
            <p className="max-w-[62ch] text-base leading-relaxed">
              We also gave Ballast's price check the real trades in that Treasury token, from 23 January 2026 to the
              attack on 22 February.
            </p>
            <dl className="mt-6 grid gap-px border border-line bg-line sm:grid-cols-3">
              {[
                ["Refused", "the real trade at $106.74 that made the theft possible"],
                ["3 of 5,543", "honest trades before it paused lending"],
                ["36 seconds", "until lending was open again, with nobody called"],
              ].map(([figure, meaning]) => (
                <div key={figure} className="flex flex-col-reverse justify-end bg-bg p-5">
                  <dt className="mt-2 text-sm leading-relaxed text-fg-dim">{meaning}</dt>
                  <dd className="text-2xl font-bold tracking-[-0.03em]">{figure}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-4 max-w-[62ch] text-sm leading-relaxed text-fg-dim">
              The trades come from Stellar's public records. What the token was worth to its issuer is an estimate, worked
              back from today's value and yearly rate.
            </p>
          </div>
        </section>

        <section className="border-t border-line py-16 md:py-24">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <h2 className={heading}>Check every step</h2>
            <p className="max-w-[52ch] text-sm leading-relaxed text-fg-dim">
              Run on {day}. The refusals are real transactions too: they were sent, and the contract turned them down.
            </p>
          </div>
          <div className="relative mt-8 overflow-x-auto border border-line">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead className="border-b border-line text-xs text-fg-dim">
                <tr>
                  <th scope="col" className="px-4 py-2 font-normal">Step</th>
                  <th scope="col" className="px-4 py-2 font-normal">What happened</th>
                  <th scope="col" className="px-4 py-2 font-normal">Result</th>
                  <th scope="col" className="px-4 py-2 font-normal">Transaction</th>
                </tr>
              </thead>
              <tbody>
                {record.steps.map((s, i) => (
                  <tr key={s.id} className="border-b border-line last:border-0">
                    <td className="px-4 py-2.5 tabular-nums text-fg-dim">{i + 1}</td>
                    <td className="px-4 py-2.5">{s.text}</td>
                    <td
                      className={`px-4 py-2.5 capitalize ${s.id === "open-borrow" ? "font-bold text-accent" : OUTCOME_CLASS[s.outcome]}`}
                    >
                      {s.outcome}
                    </td>
                    <td className="px-4 py-2.5">
                      <a className={link} href={txUrl(s.hash)} target="_blank" rel="noreferrer">
                        <span className="sr-only">Step {i + 1} transaction </span>
                        {s.hash.slice(0, 8)}
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <dl className="mt-6 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {contracts.map(([name, id]) => (
              <div key={id}>
                <dt className="text-xs text-fg-dim">{name}</dt>
                <dd>
                  <a className={link} href={contractUrl(id)} target="_blank" rel="noreferrer">
                    {short(id)}
                  </a>
                </dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="grid grid-cols-1 gap-x-10 gap-y-10 border-t border-line py-16 md:py-24 lg:grid-cols-2">
          <div>
            <h2 className={heading}>What is not real</h2>
            <ul className="mt-6 max-w-[60ch] space-y-3 text-sm leading-relaxed text-fg-dim">
              <li>Testnet only. The dollars and the fund shares are test tokens. Nothing here has been audited.</li>
              <li>
                Both Blend pools run Blend's unmodified code, the same as the pool that was drained, but they are our own
                copies with our own settings. Blend's code is not at fault: what matters is the price a pool is told to
                read. At the honest price the drained one turns this same request down.
              </li>
              <li>
                The real attack moved an exchange's price with one tiny trade. Ours moves a small pool with{" "}
                {whole(toNumber(record.amounts.pump))} test dollars. The faked price is about the same.
              </li>
              <li>
                Ballast had 100,000 ready for this borrower and held {whole(shares)} shares worth {whole(worth)}. We gave
                it the faked price on purpose.
              </li>
            </ul>
          </div>
          <div>
            <h2 className={heading}>Do it yourself</h2>
            <p className="mt-6 max-w-[60ch] text-sm leading-relaxed text-fg-dim">
              The first command checks this page against Stellar. The second runs the whole attack again with new
              accounts and new contracts. No wallet and no keys needed.
            </p>
            <pre className="mt-4 overflow-x-auto border border-line bg-bg-raised p-4 text-sm leading-relaxed">
              <code>{"pnpm install\npnpm replay:verify\npnpm replay:run"}</code>
            </pre>
          </div>
        </section>
      </main>

      <footer className="border-t border-line py-6 text-xs text-fg-dim">
        Built by Ballast, which lends dollars against tokenized Treasuries on Stellar. Testnet software.
      </footer>
    </div>
  );
}
