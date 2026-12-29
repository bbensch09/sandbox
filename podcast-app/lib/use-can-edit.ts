import { useEffect, useState } from 'react';

/** null until known. Display only: every write route checks for itself. */
export function useCanEdit(): boolean | null {
  const [canEdit, setCanEdit] = useState<boolean | null>(null);
  useEffect(() => {
    fetch('/api/me')
      .then((r) => r.json())
      .then((d) => setCanEdit(!!d.canEdit))
      .catch(() => setCanEdit(false));
  }, []);
  return canEdit;
}
