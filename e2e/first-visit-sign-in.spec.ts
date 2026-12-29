// AGE-10133 C-0-15: "sign in" on /about#cost leads to /map#account. On a first visit that went back to the guest home, which
// has no sign-in. Nothing is stubbed or created here: the test only opens the dialog.
import {test, expect} from './fixtures.ts';

test('sign in on the About page opens the sign-in on a first visit', async ({page}) => {
  await page.goto('/about#cost');
  await page.getByRole('main').getByRole('link', {name: 'sign in', exact: true}).click();
  await expect(page).toHaveURL(/\/map\?coast=central/);
  await expect(page.locator('#account-create')).toBeVisible({timeout: 30_000});
  await expect(page.locator('#account-signin')).toBeVisible();
});
