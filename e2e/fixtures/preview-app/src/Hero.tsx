import { useState } from "react";

import { navigate } from "./router";

export function Hero() {
  const [bags, setBags] = useState(0);
  return (
    <section className="rise relative overflow-hidden rounded-3xl bg-gradient-to-br from-amber-900 via-orange-800 to-rose-800 px-6 py-10 text-amber-50 shadow-xl">
      <div className="absolute -right-10 -top-10 size-40 rounded-full bg-amber-300/20 blur-2xl" />
      <p className="font-mono text-xs uppercase tracking-widest text-amber-200/80">Small batch</p>
      <h1 className="mt-2 bg-gradient-to-r from-amber-100 to-rose-200 bg-clip-text text-4xl font-bold leading-tight text-transparent">
        Coffee, roasted this morning
      </h1>
      <p className="mt-3 max-w-prose text-amber-100/90">Posted to your door while it is still loud.</p>
      <div className="mt-6 flex items-center gap-3">
        <button
          type="button"
          data-testid="add-bag"
          onClick={() => setBags(bags + 1)}
          className="rounded-full bg-amber-300 px-5 py-2.5 font-semibold text-amber-950 shadow-lg shadow-black/30"
        >
          Add a bag
        </button>
        <span data-testid="bags" className="font-mono text-sm tabular-nums">{bags} in basket</span>
      </div>
      <a href="/pricing" onClick={(event) => { event.preventDefault(); navigate("/pricing"); }} className="mt-4 inline-block underline underline-offset-4">
        See prices
      </a>
    </section>
  );
}
