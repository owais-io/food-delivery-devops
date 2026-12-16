import { useEffect, useState } from 'react';
import { api, loadSession, saveSession } from './api.js';

const money = (n) => `$${n.toFixed(2)}`;
const STEPS = ['placed', 'picked_up', 'on_the_way', 'delivered'];
const LABELS = { placed: 'Placed', picked_up: 'Picked up', on_the_way: 'On the way', delivered: 'Delivered' };

// Runs an async action while tracking its busy and error state.
function useAction(action) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (...args) => {
    setBusy(true);
    setError('');
    try {
      await action(...args);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, error };
}

const formData = (event) => {
  event.preventDefault();
  return Object.fromEntries(new FormData(event.target));
};

const ErrorText = ({ children }) => children && <p className="error" role="alert">{children}</p>;

function Login({ onLogin }) {
  const [isNew, setIsNew] = useState(false);
  const { run, busy, error } = useAction(async (fields) => {
    onLogin(await api(isNew ? '/users/register' : '/users/login', fields));
  });
  return (
    <form className="card narrow" onSubmit={(e) => run(formData(e))}>
      <h2>{isNew ? 'Create account' : 'Log in'}</h2>
      {isNew && <label>Name<input name="name" required maxLength={100} autoComplete="name" /></label>}
      <label>Email<input name="email" type="email" required autoComplete="email" /></label>
      <label>Password
        <input name="password" type="password" required minLength={isNew ? 8 : undefined}
          autoComplete={isNew ? 'new-password' : 'current-password'} />
      </label>
      <ErrorText>{error}</ErrorText>
      <button disabled={busy}>{isNew ? 'Sign up' : 'Log in'}</button>
      <button type="button" className="link" onClick={() => setIsNew(!isNew)}>
        {isNew ? 'I already have an account' : 'Create a new account'}
      </button>
    </form>
  );
}

function Food({ onDone }) {
  const [restaurants, setRestaurants] = useState([]);
  const [restaurant, setRestaurant] = useState(null);
  const [cart, setCart] = useState({});
  const load = useAction(async () => setRestaurants(await api('/restaurants')));
  const open = useAction(async (id) => {
    setRestaurant(await api(`/restaurants/${id}`));
    setCart({});
  });
  const order = useAction(async ({ address }) => {
    const items = Object.entries(cart).filter(([, quantity]) => quantity > 0)
      .map(([id, quantity]) => ({ itemId: Number(id), quantity }));
    await api('/orders', { restaurantId: restaurant.id, items, address });
    onDone();
  });
  useEffect(() => { load.run(); }, []);

  if (!restaurant) {
    return (
      <>
        <h2>Restaurants</h2>
        <ErrorText>{load.error || open.error}</ErrorText>
        <div className="grid">
          {restaurants.map((r) => (
            <button key={r.id} className="card restaurant" disabled={open.busy} onClick={() => open.run(r.id)}>
              <span className="emoji">{r.emoji}</span><strong>{r.name}</strong><small>{r.cuisine}</small>
            </button>
          ))}
        </div>
      </>
    );
  }

  const total = restaurant.menu.reduce((sum, m) => sum + m.price * (cart[m.id] || 0), 0);
  const change = (id, by) => setCart({ ...cart, [id]: Math.min(20, Math.max(0, (cart[id] || 0) + by)) });
  return (
    <form className="card" onSubmit={(e) => order.run(formData(e))}>
      <button type="button" className="link" onClick={() => setRestaurant(null)}>← All restaurants</button>
      <h2>{restaurant.emoji} {restaurant.name}</h2>
      {restaurant.menu.map((m) => (
        <div key={m.id} className="row">
          <span>{m.name}<small>{money(m.price)}</small></span>
          <span className="quantity">
            <button type="button" aria-label={`Remove ${m.name}`} onClick={() => change(m.id, -1)}>−</button>
            {cart[m.id] || 0}
            <button type="button" aria-label={`Add ${m.name}`} onClick={() => change(m.id, 1)}>+</button>
          </span>
        </div>
      ))}
      <label>Delivery address<input name="address" required maxLength={300} /></label>
      <ErrorText>{order.error}</ErrorText>
      <button disabled={order.busy || total === 0}>Place order · {money(total)}</button>
    </form>
  );
}

function Parcel({ onDone }) {
  const [weight, setWeight] = useState('1');
  const { run, busy, error } = useAction(async (fields) => {
    await api('/parcels', fields);
    onDone();
  });
  return (
    <form className="card" onSubmit={(e) => run(formData(e))}>
      <h2>📦 Send a parcel</h2>
      <p>$5.00 plus $2.00 per kg, up to 50 kg.</p>
      <label>What are you sending?<input name="description" required maxLength={300} /></label>
      <label>Pickup address<input name="pickup" required maxLength={300} /></label>
      <label>Drop-off address<input name="dropoff" required maxLength={300} /></label>
      <label>Weight (kg)
        <input name="weightKg" type="number" min="0.1" max="50" step="0.1" required
          value={weight} onChange={(e) => setWeight(e.target.value)} />
      </label>
      <ErrorText>{error}</ErrorText>
      <button disabled={busy}>Book parcel · {money(5 + 2 * Number(weight))}</button>
    </form>
  );
}

function Activity() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let timer;
    let active = true;
    const refresh = async () => {
      try {
        const [orders, parcels, deliveries, notifications] = await Promise.all(
          ['/orders', '/parcels', '/deliveries', '/notifications'].map((path) => api(path)));
        if (active) { setData({ orders, parcels, deliveries, notifications }); setError(''); }
      } catch (err) {
        if (active) setError(err.message);
      }
      if (active) timer = setTimeout(refresh, 3000);
    };
    refresh();
    return () => { active = false; clearTimeout(timer); };
  }, []);

  if (!data) return error ? <ErrorText>{error}</ErrorText> : <p>Loading…</p>;
  const status = (kind, id) => data.deliveries.find((d) => d.kind === kind && d.refId === id)?.status ?? 'placed';
  const entries = [
    ...data.orders.map((o) => ({
      kind: 'food', id: o.id, title: `🍽️ Order #${o.id} · ${o.restaurant}`, price: o.total, at: o.createdAt,
      detail: o.items.map((i) => `${i.quantity} × ${i.name}`).join(', '),
    })),
    ...data.parcels.map((p) => ({
      kind: 'parcel', id: p.id, title: `📦 Parcel #${p.id} · ${p.description}`, price: p.price, at: p.createdAt,
      detail: `${p.pickup} → ${p.dropoff}`,
    })),
  ].sort((a, b) => new Date(b.at) - new Date(a.at));

  return (
    <>
      <ErrorText>{error}</ErrorText>
      <h2>My deliveries</h2>
      {!entries.length && <p>Nothing yet. Order some food or send a parcel.</p>}
      {entries.map((e) => {
        const step = STEPS.indexOf(status(e.kind, e.id));
        return (
          <div key={`${e.kind}-${e.id}`} className="card">
            <div className="row"><strong>{e.title}</strong><span>{money(e.price)}</span></div>
            <small>{e.detail}</small>
            <ol className="steps">
              {STEPS.map((s, i) => (
                <li key={s} className={i <= step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>
                  {LABELS[s]}
                </li>
              ))}
            </ol>
          </div>
        );
      })}
      <h2>Notifications</h2>
      <ul className="card notifications">
        {data.notifications.map((n) => (
          <li key={n.id}><span>{n.message}</span><small>{new Date(n.createdAt).toLocaleTimeString()}</small></li>
        ))}
        {!data.notifications.length && <li>No notifications yet.</li>}
      </ul>
    </>
  );
}

const TABS = { food: 'Order food', parcel: 'Send parcel', activity: 'My deliveries' };

export default function App() {
  const [session, setSession] = useState(loadSession);
  const [tab, setTab] = useState('food');
  const change = (next) => { saveSession(next); setSession(next); setTab('food'); };
  const done = () => setTab('activity');
  return (
    <>
      <header>
        <h1>🛵 Food & Parcel Delivery</h1>
        {session && <span>{session.user.name} <button className="link" onClick={() => change(null)}>Log out</button></span>}
      </header>
      <main>
        {!session ? <Login onLogin={change} /> : (
          <>
            <nav>
              {Object.entries(TABS).map(([id, label]) => (
                <button key={id} aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>{label}</button>
              ))}
            </nav>
            {tab === 'food' && <Food onDone={done} />}
            {tab === 'parcel' && <Parcel onDone={done} />}
            {tab === 'activity' && <Activity />}
          </>
        )}
      </main>
    </>
  );
}
