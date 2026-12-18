import { _api, addCollection } from 'iconify-icon';
import type { IconifyJSON } from '@iconify/types';
import { ICON_COLLECTIONS } from './icons.generated';
import { LEGACY_SOLAR_TO_LUCIDE } from './legacy-solar-aliases';

/**
 * Registers the icons bundled with the app and turns off Iconify's network
 * loader: an icon that is not bundled renders empty instead of being
 * downloaded from api.iconify.design. Regenerate the bundle with
 * `node scripts/build-icons.mjs`.
 */
export function registerOfflineIcons(): void {
  for (const collection of ICON_COLLECTIONS) addCollection(collection);
  registerLegacySolar(ICON_COLLECTIONS);
  _api.setFetch(() => Promise.reject(new Error('Icons are bundled; network loading is off.')));
}

/**
 * Old Solar names render with the Lucide icon that replaced them: a small
 * "solar" collection built from the bundled Lucide data. A Solar name that is
 * not in the map renders empty.
 */
function registerLegacySolar(collections: IconifyJSON[]): void {
  try {
    const lucide = collections.find((c) => c.prefix === 'lucide');
    if (!lucide) return;
    const icons: IconifyJSON['icons'] = {};
    for (const [legacy, name] of Object.entries(LEGACY_SOLAR_TO_LUCIDE)) {
      const icon = lucide.icons[name] ?? lucide.icons[lucide.aliases?.[name]?.parent ?? ''];
      if (icon) icons[legacy] = icon;
    }
    addCollection({ prefix: 'solar', icons, width: lucide.width ?? 24, height: lucide.height ?? 24 });
  } catch {
    // Old names render empty.
  }
}
