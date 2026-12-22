"""The Text Advisor privacy scan in scripts/check_repository.py (TA-C5).

docs/plans/text-advisor/02-data-model.md § Privacy invariants: over
tests/fixtures/advisor/, docs/plans/text-advisor/ and the advisor runbooks, a
NANP number must be in the fictional 555 series and an Instagram handle must be
listed in catalog/advisor/fixture-handles.json. The charter fleet fixtures and
plan (tests/fixtures/fleet/, docs/plans/charter-fleet/) get the same scan
(charter-fleet design § 17, CF-05). An email address in those files must be on a
reserved domain (example.com, .example, .test, .invalid) unless its local part
says example or placeholder. Numbers, handles and addresses that could be
real are assembled at run time, so this file never holds one either.
"""
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import tempfile
import unittest
from unittest import mock

from tests._support import ROOT


_spec = importlib.util.spec_from_file_location('check_repository', ROOT / 'scripts/check_repository.py')
check_repository = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(check_repository)


def _walk_error(error):
    """Parallel tests make and remove temp dirs under tests/fixtures, so a directory
    can vanish mid-walk: skip only that. Any other error (EIO, EACCES) fails the scan."""
    if not isinstance(error, FileNotFoundError):
        raise error


def repo_files():
    """Every file under ROOT. Path.rglob raises when a directory vanishes mid-walk;
    os.walk with _walk_error skips a vanished directory and raises on every other error."""
    for directory, _, names in os.walk(ROOT, onerror=_walk_error):
        for name in names:
            yield Path(directory, name)

FIXTURE = PurePosixPath('tests/fixtures/advisor/meta/example.json')
PLAN = PurePosixPath('docs/plans/text-advisor/03-channels.md')
ALLOWED = {'skippercast', 'sea.example', 'handle'}
# Not in the fictional series: a 555 line outside 01XX, and an ordinary line (built, never written out).
REAL_555 = '+1' + '805' + '555' + '12' + '34'
REAL = '+1' + '805' + '772' + '00' + '00'
UNLISTED = 'some' + '.boat' + '_handle'
REAL_MAIL = 'relay' + '@' + 'harbor' + '-mail.com'


def scan(text, relative=PLAN, allowed=ALLOWED):
    return check_repository.advisor_privacy(relative, text, allowed)


class ScopeTests(unittest.TestCase):
    def test_fixtures_plan_and_advisor_runbooks_are_scanned(self):
        for name in ('tests/fixtures/advisor/twilio/inbound-text.json', 'docs/plans/text-advisor/README.md',
                     'docs/operations/runbooks/advisor-relay-setup.md'):
            with self.subTest(name):
                self.assertTrue(check_repository.advisor_scoped(PurePosixPath(name)))

    def test_other_files_are_not(self):
        for name in ('tests/fixtures/http/sample.json', 'docs/operations/runbooks/rollback-release.md',
                     'docs/operations/runbooks/advisor/notes.md', 'tests/test_advisor_contacts.mjs', 'server/advisor/contacts.ts'):
            with self.subTest(name):
                self.assertFalse(check_repository.advisor_scoped(PurePosixPath(name)))


class AdvisorTestFileTests(unittest.TestCase):
    """Hardening: the handle rule also covers tests/test_advisor_*.mjs (mentions and quoted handle fields)."""

    def test_scope(self):
        self.assertTrue(check_repository.advisor_test_file(PurePosixPath('tests/test_advisor_skippers.mjs')))
        for name in ('tests/test_accounts.mjs', 'tests/fixtures/test_advisor_x.mjs', 'tests/test_advisor_x.py'):
            with self.subTest(name):
                self.assertFalse(check_repository.advisor_test_file(PurePosixPath(name)))

    def test_listed_handles_pass(self):
        text = "addBoat(sql, {instagram: 'sea.example'}); caption('Follow @SkipperCast and @Sea.Example.'); collaborators: ['@sea.example', 'skippercast']"
        self.assertEqual(check_repository.advisor_test_handles(PurePosixPath('tests/test_advisor_x.mjs'), text, ALLOWED), [])

    def test_unlisted_handles_fail_without_naming_them(self):
        relative = PurePosixPath('tests/test_advisor_x.mjs')
        for text in (f"caption('aboard @{UNLISTED}')", f"addBoat(sql, {{instagram: '{UNLISTED}'}})", f'{{username: "@{UNLISTED}"}}',
                     f"post({{collaborators: ['sea.example', '{UNLISTED}']}})"):
            with self.subTest(text[:20]):
                errors = check_repository.advisor_test_handles(relative, 'first line\n' + text, ALLOWED)
                self.assertEqual(len(errors), 1)
                self.assertIn(f'{relative}:2: Instagram handle not in', errors[0])
                self.assertNotIn(UNLISTED, errors[0])

    def test_emails_paths_and_versions_are_not_handles(self):
        text = "mail@example.com, import('@scope/pkg'), 'claude-haiku-5@2026', instagram: null"
        self.assertEqual(check_repository.advisor_test_handles(PurePosixPath('tests/test_advisor_x.mjs'), text, ALLOWED), [])


class PhoneTests(unittest.TestCase):
    def test_fictional_series_passes(self):
        self.assertEqual(scan('call +15555550123, +15559876543, +18055550100 or +18055550199'), [])

    def test_numbers_outside_the_series_fail(self):
        for number in (REAL, REAL_555, '+1' + '805' + '555' + '02' + '00'):
            with self.subTest(number[-4:]):
                errors = scan(f'line one\nreach the skipper at {number} today')
                self.assertEqual(len(errors), 1)
                self.assertIn(f'{PLAN}:2: phone number outside the fictional 555 series', errors[0])

    def test_the_message_never_carries_the_number(self):
        (error,) = scan(f'"from": "{REAL}"', FIXTURE)
        self.assertNotIn(REAL, error)
        self.assertNotIn(REAL[2:], error)

    def test_separated_digits_and_other_countries_are_not_e164_nanp(self):
        self.assertEqual(scan('(805) 772-0000, 805-772-0000, +447700900123'), [])


class HandleTests(unittest.TestCase):
    def test_listed_mentions_pass_in_any_case_and_before_a_period(self):
        self.assertEqual(scan('Follow @SkipperCast. Tagged @Sea.Example. The boat\'s `@handle`.'), [])

    def test_an_unlisted_mention_fails_without_echoing_it(self):
        (error,) = scan(f'Thanks, tagged @{UNLISTED} on your posts.')
        self.assertIn('Instagram handle not in catalog/advisor/fixture-handles.json', error)
        self.assertNotIn(UNLISTED, error)

    def test_emails_paths_and_npm_scopes_are_not_handles(self):
        self.assertEqual(scan('mail owner@example.test; import @anthropic-ai/sdk and @block65/webcrypto-web-push; '
                              'see https://www.instagram.com/@x/ and a.b@c.d'), [])

    def test_one_character_mentions_are_ignored(self):
        self.assertEqual(scan('"Also aboard: @x." for handles past the three'), [])

    def test_json_handle_fields_are_checked_at_any_depth(self):
        listed = json.dumps({'data': [{'username': 'sea.example'}], 'boat': {'instagram': '@Sea.Example'},
                             'post': {'collaborators': ['skippercast']}})
        self.assertEqual(scan(listed, FIXTURE), [])
        for document in ({'username': UNLISTED}, {'boat': {'instagram': UNLISTED}}, {'post': {'collaborators': ['sea.example', UNLISTED]}},
                         {'value': {'from': {'id': '1', 'handle': UNLISTED}}}):
            with self.subTest(document):
                errors = scan(json.dumps(document), FIXTURE)
                self.assertEqual(errors, [f'{FIXTURE}: handle field value not in catalog/advisor/fixture-handles.json'])

    def test_other_json_fields_and_non_handles_are_not_handles(self):
        self.assertEqual(scan(json.dumps({'name': UNLISTED, 'text': 'Sea Example', 'username': 'Not A Handle!', 'instagram': None}), FIXTURE), [])

    def test_handle_fields_only_count_in_json(self):
        self.assertEqual(scan(f'"username": "{UNLISTED}"', PLAN), [])


class EmailTests(unittest.TestCase):
    def test_reserved_domains_and_fictional_local_parts_pass(self):
        self.assertEqual(scan('relay-only@example.com, ops@example.org, info@seaexample.example, owner@example.test, '
                              'x@bad.invalid, me@localhost.localhost and seaexample.bookings@' + 'gmail' + '.com'), [])

    def test_image_names_and_short_labels_are_not_addresses(self):
        self.assertEqual(scan('<img src="/img/logo@2x.png"> hero@3x.webp a.b@c.d'), [])

    def test_an_address_on_a_real_domain_fails_without_echoing_it(self):
        for text in (f'line one\nUse an address only for this (for example `{REAL_MAIL}`)', f'"from": "{REAL_MAIL}"'):
            with self.subTest(text[:9]):
                (error,) = scan(text)
                self.assertIn(': email address outside the reserved example domains', error)
                self.assertNotIn(REAL_MAIL.split('@')[0], error)
                self.assertNotIn(REAL_MAIL.split('@')[1], error)
        (error,) = scan(f'line one\nmail {REAL_MAIL}')
        self.assertTrue(error.startswith(f'{PLAN}:2: '))

    def test_a_lookalike_reserved_suffix_is_not_reserved(self):
        for domain in ('example.com.' + 'harbor' + '.net', 'notexample' + '.com', 'test' + 'harbor.com'):
            with self.subTest(domain.split('.')[-2]):
                self.assertEqual(len(scan('relay@' + domain)), 1)


class FixtureHandleListTests(unittest.TestCase):
    def test_the_committed_list_loads_and_every_fixture_handle_is_fictional(self):
        allowed, problems = check_repository.load_fixture_handles()
        self.assertEqual(problems, [])
        data = json.loads((ROOT / check_repository.FIXTURE_HANDLES).read_text(encoding='utf-8'))
        self.assertEqual(set(data['own']), {'skippercast'})
        self.assertTrue(all('example' in h or 'placeholder' in h for h in data['fictional']))
        self.assertTrue({'skippercast', 'sea.example', 'deckhand.example'} <= allowed)

    def test_a_real_looking_fictional_entry_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'catalog/advisor').mkdir(parents=True)
            (root / check_repository.FIXTURE_HANDLES).write_text(json.dumps({'own': {'skippercast': 'ours'},
                'fictional': {UNLISTED: 'looks real', 'Upper.Example': 'not lower case'}, 'placeholders': {}}))
            allowed, problems = check_repository.load_fixture_handles(root)
        self.assertEqual(allowed, {'skippercast'})
        self.assertEqual(len(problems), 2)
        self.assertTrue(all(UNLISTED not in p for p in problems))

    def test_a_missing_list_is_a_problem(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(check_repository.load_fixture_handles(Path(tmp)), (set(), [f'{check_repository.FIXTURE_HANDLES}: missing or not JSON']))


class FleetScopeTests(unittest.TestCase):
    """CF-05 (charter-fleet design § 17): the scan also covers the fleet fixtures and plan."""

    PROFILE = PurePosixPath('tests/fixtures/fleet/profiles/party.json')

    def test_fleet_fixtures_and_plan_are_scanned(self):
        for name in ('tests/fixtures/fleet/profiles/party.json', 'tests/fixtures/fleet/fcc/l_ship.dat',
                     'docs/plans/charter-fleet/design.md'):
            with self.subTest(name):
                self.assertTrue(check_repository.fleet_scoped(PurePosixPath(name)))
                self.assertFalse(check_repository.advisor_scoped(PurePosixPath(name)))

    def test_other_fleet_paths_are_not(self):
        for name in ('src/skippercast/fleet/profile.py', 'tests/unit/test_fleet_profile.py', 'docs/plans/charter-fleet.md',
                     'tests/fixtures/fleetwood/x.json', 'catalog/fleet/off-limits.json'):
            with self.subTest(name):
                self.assertFalse(check_repository.fleet_scoped(PurePosixPath(name)))

    def test_handles_inside_provenance_objects_are_checked(self):
        def profile(handle):
            prov = {'value': handle, 'source_url': 'https://operator.example/', 'retrieved_at': '2026-10-04T00:00:00Z',
                    'method': 'page', 'confidence': 0.9}
            return json.dumps({'boat': {'social': {'instagram': {'handle': prov, 'url': None}}}})
        self.assertEqual(scan(profile('sea.example'), self.PROFILE), [])
        self.assertEqual(scan(profile(UNLISTED), self.PROFILE),
                         [f'{self.PROFILE}: handle field value not in catalog/advisor/fixture-handles.json'])

    def test_a_value_field_outside_a_handle_field_is_not_a_handle(self):
        self.assertEqual(scan(json.dumps({'boat': {'name': {'value': UNLISTED}}}), self.PROFILE), [])

    def test_main_fails_on_a_planted_number_and_handle_in_a_fleet_fixture(self):
        prov = {'source_url': 'https://operator.example/', 'retrieved_at': '2026-10-04T00:00:00Z', 'method': 'page', 'confidence': 0.9}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'catalog/advisor').mkdir(parents=True)
            (root / check_repository.FIXTURE_HANDLES).write_bytes((ROOT / check_repository.FIXTURE_HANDLES).read_bytes())
            (root / 'tests/fixtures/fleet/profiles').mkdir(parents=True)
            fixture = root / 'tests/fixtures/fleet/profiles/boat.json'
            (root / 'docs/plans/charter-fleet').mkdir(parents=True)
            plan = root / 'docs/plans/charter-fleet/notes.md'
            fixture.write_text(json.dumps({'boat': {'phone_business': {'value': '+18055550123', **prov},
                                                    'social': {'instagram': {'handle': {'value': 'sea.example', **prov}}}}}))
            plan.write_text('Fixture boats are tagged @sea.example and reached at +18055550199.\n')
            with mock.patch.object(check_repository, 'ROOT', root), mock.patch('sys.stderr') as err, mock.patch('sys.stdout'):
                self.assertEqual(check_repository.main(), 0)
                fixture.write_text(json.dumps({'boat': {'phone_business': {'value': REAL, **prov},
                                                        'social': {'instagram': {'handle': {'value': UNLISTED, **prov}}}}}))
                self.assertEqual(check_repository.main(), 1)
                fixture.unlink()
                plan.write_text(f'line one\nThe boat is @{UNLISTED}, call {REAL_555}.\n')
                self.assertEqual(check_repository.main(), 1)
            printed = ''.join(str(call.args[0]) for call in err.write.call_args_list if call.args)
            self.assertIn('tests/fixtures/fleet/profiles/boat.json:1: phone number outside the fictional 555 series', printed)
            self.assertIn('tests/fixtures/fleet/profiles/boat.json: handle field value not in', printed)
            self.assertIn('docs/plans/charter-fleet/notes.md:2: phone number outside the fictional 555 series', printed)
            self.assertIn('docs/plans/charter-fleet/notes.md:2: Instagram handle not in', printed)
            for secret in (REAL, REAL_555, UNLISTED):
                self.assertNotIn(secret, printed)

    def test_the_committed_fleet_fixtures_and_plan_pass(self):
        allowed, _ = check_repository.load_fixture_handles()
        files = sorted(p for p in repo_files() if p.is_file() and check_repository.fleet_scoped(p.relative_to(ROOT)))
        self.assertGreaterEqual(len(files), 6, 'the fleet fixtures and the plan are found')
        errors = []
        for path in files:
            errors += check_repository.advisor_privacy(path.relative_to(ROOT), path.read_text(encoding='utf-8'), allowed)
        self.assertEqual(errors, [])


class RepositoryTests(unittest.TestCase):
    def test_the_committed_fixtures_plan_and_runbooks_pass(self):
        allowed, _ = check_repository.load_fixture_handles()
        files = sorted(p for p in repo_files() if p.is_file() and check_repository.advisor_scoped(p.relative_to(ROOT))
                       and 'var' not in p.relative_to(ROOT).parts)
        self.assertGreater(len(files), 100, 'the fixtures, the plan and the runbooks are all found')
        errors = []
        for path in files:
            try:
                text = path.read_text(encoding='utf-8')
            except UnicodeDecodeError:
                continue   # the vision PNGs: pinned by hash in scripts/web-vendor-sha256.json
            errors += check_repository.advisor_privacy(path.relative_to(ROOT), text, allowed)
        self.assertEqual(errors, [])

    def test_main_fails_on_a_planted_number_and_handle(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'catalog/advisor').mkdir(parents=True)
            (root / check_repository.FIXTURE_HANDLES).write_bytes((ROOT / check_repository.FIXTURE_HANDLES).read_bytes())
            (root / 'tests/fixtures/advisor/bluebubbles').mkdir(parents=True)
            (root / 'tests/fixtures/advisor/bluebubbles/text.json').write_text(json.dumps({'data': {'handle': {'address': '+15555550101'}}}))
            with mock.patch.object(check_repository, 'ROOT', root), mock.patch('sys.stderr') as err, mock.patch('sys.stdout'):
                self.assertEqual(check_repository.main(), 0)
                (root / 'tests/fixtures/advisor/bluebubbles/text.json').write_text(json.dumps({'data': {'handle': {'address': REAL}}, 'username': UNLISTED}))
                self.assertEqual(check_repository.main(), 1)
            printed = ''.join(str(call.args[0]) for call in err.write.call_args_list if call.args)
            self.assertIn('tests/fixtures/advisor/bluebubbles/text.json:1: phone number outside the fictional 555 series', printed)
            self.assertIn('handle field value not in', printed)
            self.assertNotIn(REAL, printed)
            self.assertNotIn(UNLISTED, printed)


class MarkdownLinkTests(unittest.TestCase):
    def run_main(self, readme, files=('guide.md', 'a b.md')):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'root'
            (root / 'catalog/advisor').mkdir(parents=True)
            (root / check_repository.FIXTURE_HANDLES).write_bytes((ROOT / check_repository.FIXTURE_HANDLES).read_bytes())
            for name in files:
                (root / name).parent.mkdir(exist_ok=True)
                (root / name).write_text('ok\n')
            (root / 'README.md').write_text(readme)
            (Path(tmp) / 'outside.md').write_text('x\n')
            with mock.patch.object(check_repository, 'ROOT', root), mock.patch('sys.stderr') as err, mock.patch('sys.stdout'):
                code = check_repository.main()
            return code, ''.join(str(c.args[0]) for c in err.write.call_args_list if c.args)

    def test_network_path_links_are_external(self):
        for dest in ('//docs.example.test/guide.md', '//docs.example.test/deep/missing.md?view=1#part',
                     '<//docs.example.test/deep/missing.md>', 'https://docs.example.test/deep/missing.md'):
            with self.subTest(dest=dest):
                code, printed = self.run_main(f'[x]({dest})\n')
                self.assertEqual((code, printed), (0, ''))

    def test_local_links_still_checked(self):
        self.assertEqual(self.run_main('[g](guide.md)\n')[0], 0)
        code, printed = self.run_main('[m](missing.md)\n')
        self.assertEqual(code, 1)
        self.assertIn('README.md: missing or external local link missing.md', printed)
        code, printed = self.run_main('[n](//docs.example.test/g.md) [m](missing.md)\n')
        self.assertEqual(code, 1)
        self.assertIn('link missing.md', printed)
        self.assertNotIn('docs.example.test', printed)

    def test_root_relative_and_parent_escape_are_not_external(self):
        code, printed = self.run_main('[g](/guide.md)\n')
        self.assertEqual(code, 1)
        self.assertIn('link /guide.md', printed)
        code, printed = self.run_main('[o](../outside.md)\n')
        self.assertEqual(code, 1)
        self.assertIn('link ../outside.md', printed)

    def test_empty_fragment_and_encoded_local_controls(self):
        self.assertEqual(self.run_main('[a]() [b](#section) [c](a%20b.md)\n')[0], 0)
        code, printed = self.run_main('[c](no%20such.md)\n')
        self.assertEqual(code, 1)
        self.assertIn('link no%20such.md', printed)

    def test_external_link_does_not_disable_privacy_scan(self):
        secret = 'ghp_' + 'A1b2' * 8
        code, printed = self.run_main(f'[n](//docs.example.test/g.md)\n{secret}\n')
        self.assertEqual(code, 1)
        self.assertIn('README.md: possible GitHub credential', printed)
        self.assertNotIn(secret, printed)

    def test_a_planted_file_with_a_private_name_is_refused(self):
        self.assertEqual(self.run_main('ok\n', files=('fish-day.json', 'brain.md'))[0], 0)
        for name in ('fish-brain-day.json', 'test_fish_brain_day.mjs', 'fishbrain_keys.py', 'FishBrain.md', 'fishbrain/notes.md'):
            with self.subTest(name=name):
                self.assertEqual(self.run_main('ok\n', files=(name,)), (1, f'{name}: belongs in the private repository\n'))


if __name__ == '__main__':
    unittest.main()
