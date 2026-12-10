import { useEffect } from 'react';
import { useApp } from '../App.tsx';
import type { SyncMode } from '../state.ts';

// Перед синхронизацией: расставить ли дорожки по продолжительности материала. Ответ запоминается и применяется
// везде — на таймлинии, в карточках, в мультивью и в экспорте; после ответа сразу идёт синхронизация.
export function OrderDialog({ mode }: { mode: SyncMode }) {
  const { state, dispatch, doSync, setMaterialOrder } = useApp();
  const answer = (on: boolean) => {
    setMaterialOrder(on);
    dispatch({ type: 'order-ask', mode: null });
    void doSync(mode);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dispatch({ type: 'order-ask', mode: null });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dispatch]);

  return (
    <div className="scrim">
      <div className="dialog order-dialog" role="dialog" aria-label="Порядок дорожек">
        <h2>Расставить источники по продолжительности?</h2>
        <p className="lead">
          Дорожки встанут по количеству материала: сверху — камеры, которые снимали меньше всего, ниже — те, что снимали
          дольше; рекордеры и петлички — под камерами. В таком же порядке они лягут и в монтажке: основная камера — ниже
          всех видеодорожек, короткие вставки — над ней.
        </p>
        <div className="note">«Нет» — дорожки останутся в том порядке, в каком вы их добавили. На саму синхронизацию выбор не влияет.</div>
        <div className="dialog-actions">
          <button className="btn" autoFocus={!state.materialOrder} onClick={() => answer(false)}>Нет, оставить как есть</button>
          <button className="btn primary" autoFocus={state.materialOrder} onClick={() => answer(true)}>Да, расставить</button>
        </div>
      </div>
    </div>
  );
}
