const plans = [
  { name: "Taster", price: 9, note: "One 250 g bag" },
  { name: "Regular", price: 24, note: "Three bags, every month" },
  { name: "Office", price: 88, note: "A sack, and a grinder on loan" },
];

export function Pricing() {
  return (
    <section className="space-y-4">
      <h1 className="text-3xl font-bold">Prices</h1>
      {plans.map((plan) => (
        <article key={plan.name} className="flex items-center justify-between rounded-2xl border border-amber-900/15 bg-white p-5 shadow-sm">
          <div>
            <h2 className="text-lg font-semibold">{plan.name}</h2>
            <p className="text-sm text-stone-500">{plan.note}</p>
          </div>
          <p className="price font-mono text-2xl font-bold text-amber-900">{plan.price}</p>
        </article>
      ))}
    </section>
  );
}
