import { Hero } from "./Hero";
import { Orders } from "./Orders";
import { Pricing } from "./Pricing";
import { navigate, usePath } from "./router";

const TABS = [["/", "Shop"], ["/pricing", "Prices"], ["/orders", "Orders"]] as const;

export function App() {
  const path = usePath();
  return (
    <div className="mx-auto max-w-2xl px-4 pb-24">
      <header className="sticky top-0 z-10 -mx-4 flex items-center gap-3 border-b border-amber-900/10 bg-[var(--cream)]/90 px-4 py-3 backdrop-blur">
        <img src="/logo.svg" alt="" className="size-8" />
        <strong>Northwind</strong>
        <nav className="ml-auto flex gap-4 text-sm">
          {TABS.map(([to, label]) => (
            <a key={to} href={to} aria-current={path === to ? "page" : undefined}
              className="aria-[current=page]:font-semibold aria-[current=page]:text-amber-900"
              onClick={(event) => { event.preventDefault(); navigate(to); }}>{label}</a>
          ))}
        </nav>
      </header>
      <main className="pt-6">
        {path === "/pricing" ? <Pricing /> : path.startsWith("/orders") ? <Orders id={path.split("/")[2]} /> : (
          <>
            <Hero />
            <ul className="mt-6 grid grid-cols-2 gap-3">
              {["Single origin", "Roasted to order", "Letterbox sized", "Carbon counted", "Plain prices", "Skip a month"].map((feature) => (
                <li key={feature} className="rounded-2xl bg-white p-4 text-sm shadow-sm">
                  <svg viewBox="0 0 24 24" className="mb-2 size-5 fill-none stroke-amber-700 stroke-2"><path d="m5 13 4 4L19 7" /></svg>
                  {feature}
                </li>
              ))}
            </ul>
            <section className="mt-10 space-y-3 text-stone-700">
              <h2 className="text-xl font-semibold text-stone-900">Where it comes from</h2>
              <p>Six farms, every one visited. The cherries are picked by hand between October and March, washed the same evening, and dried on raised beds for three weeks.</p>
              <p>We buy the whole harvest at a price agreed before it is picked, so that a bad year is ours and not theirs.</p>
              <a href="mailto:hello@northwind.example" className="inline-block underline underline-offset-4">Ask us anything</a>
            </section>
          </>
        )}
      </main>
    </div>
  );
}
