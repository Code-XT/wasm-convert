type Choice = 'auto' | 'light' | 'dark';

const KEY = 'theme';
const COLORS = { light: '#F5F8FA', dark: '#13171D' };

function saved(): Choice {
  try {
    const t = localStorage.getItem(KEY);
    return t === 'light' || t === 'dark' ? t : 'auto';
  } catch {
    return 'auto';
  }
}

function apply(choice: Choice) {
  const root = document.documentElement;
  if (choice === 'auto') delete root.dataset.theme;
  else root.dataset.theme = choice;

  // Browser chrome colour: follow the choice, or the system when on auto.
  const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  metas.forEach((m) => {
    const forDark = m.media.includes('dark');
    m.content = choice === 'auto' ? (forDark ? COLORS.dark : COLORS.light) : COLORS[choice];
  });

  document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.themeChoice === choice));
  });
}

export function setupTheme() {
  apply(saved());
  document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]').forEach((b) => {
    b.addEventListener('click', () => {
      const choice = b.dataset.themeChoice as Choice;
      try {
        if (choice === 'auto') localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, choice);
      } catch {
        /* private mode: still applies for this visit */
      }
      apply(choice);
    });
  });
}
