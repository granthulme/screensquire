'use client';

import { useActionState } from 'react';
import { greet } from './actions';

export default function Page() {
  const [greeting, action] = useActionState(greet, '');
  const fail = () => {
    throw new Error('App boom');
  };
  return (
    <main>
      <h1 id="title">Fixture v1</h1>
      <button id="fail" type="button" onClick={fail}>
        Fail
      </button>
      <form action={action}>
        <input name="name" defaultValue="Ada" aria-label="Name" />
        <button id="greet" type="submit">
          Greet
        </button>
      </form>
      <p id="greeting">{greeting}</p>
    </main>
  );
}
