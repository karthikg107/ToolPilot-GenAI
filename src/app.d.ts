import type { Actor } from './lib/shared/contracts';
declare global {
  namespace App {
    interface Locals { actor?: Actor; demo: boolean }
  }
}
export {};
