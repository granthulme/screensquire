export default function PagesRoute() {
  const fail = () => {
    throw new Error('Pages boom');
  };
  return (
    <main>
      <h1 id="title">Pages route</h1>
      <button id="fail" type="button" onClick={fail}>
        Fail
      </button>
    </main>
  );
}
