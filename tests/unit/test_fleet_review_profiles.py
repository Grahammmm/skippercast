"""Review metadata for a single synthetic profile import."""
import unittest

from skippercast.fleet import ops


class ProfileReviewTests(unittest.TestCase):
    def test_profile_review_carries_only_a_digest_bound_to_the_vessel(self):
        subject = "a" * 32
        digest = ops.sha256("synthetic profile")
        fingerprint = f"{subject}|{digest}"
        review = {"op": "review.open", "kind": "profile-import", "fingerprint": fingerprint,
                  "subject_id": subject, "candidate_json": {"sha256": digest}, "opened_at": "2026-10-05T09:47:00Z"}
        row = ops.validate_op(review, 0, "CA")
        self.assertEqual(row.id, ops.review_id("profile-import", fingerprint))
        for change in ({"subject_id": "b" * 32}, {"candidate_json": {"sha256": ops.sha256("other")}},
                       {"candidate_json": {"sha256": digest, "name": "Sample"}}, {"candidate_json": None},
                       {"proposal_json": {"name": "Sample"}}, {"fingerprint": subject + "|short"}):
            with self.subTest(change=change), self.assertRaises(ops.OpError):
                ops.validate_op({**review, **change}, 0, "CA")
