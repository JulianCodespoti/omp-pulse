import { useEffect, useRef, useState } from "react";

interface Order { id: number; name: string; bags: number; state: string }

/** Drawn on a canvas, which no copy of the document's markup contains. */
function Chart({ orders }: { orders: Order[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, 320, 120);
    orders.forEach((order, index) => {
      context.fillStyle = ["#b45309", "#9f1239", "#4d7c0f"][index % 3]!;
      context.fillRect(20 + index * 100, 110 - order.bags * 3, 60, order.bags * 3);
    });
  }, [orders]);
  return <canvas ref={canvas} width={320} height={120} className="w-full rounded-xl bg-white" data-testid="chart" />;
}

export function Orders({ id }: { id?: string }) {
  const [orders, setOrders] = useState<Order[]>([]);
  useEffect(() => { void fetch("/api/orders").then((response) => response.json()).then(setOrders); }, []);
  const order = orders.find((item) => String(item.id) === id);
  return (
    <section className="space-y-4">
      <h1 className="text-3xl font-bold">{order ? order.name : "Orders"}</h1>
      <Chart orders={orders} />
      <div className="h-56 overflow-y-auto rounded-2xl border border-amber-900/15 bg-white" data-testid="order-list">
        {orders.flatMap((item) => [0, 1, 2, 3].map((copy) => (
          <div key={`${item.id}-${copy}`} className="flex items-center justify-between border-b border-stone-100 px-4 py-3">
            <span>{item.name}</span>
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900">{item.state}</span>
          </div>
        )))}
      </div>
    </section>
  );
}
