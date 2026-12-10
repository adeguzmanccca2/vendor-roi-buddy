-- One-time cleanup: emailed-import log rows that were filed under a
-- dealership they didn't belong to.
--
-- Before this fix, api/inbound-email/dms.ts filed rows it couldn't match to
-- any dealership ("location ... did not match any ...") under the FIRST
-- dealership on the sending domain — e.g. a Bayshore Ford report rejected
-- into West Chester Fred Beans' Import Logs, showing that dealership the
-- file name, sender and other stores' names. Those rows now go to
-- organization_id NULL (admins only: admin > DMS Import Logs), and this
-- moves the existing ones there too. Nothing was imported by these rows
-- (rows_imported = 0), so no lead or sale moves.

UPDATE public.dms_import_logs
SET organization_id = NULL
WHERE organization_id IS NOT NULL
  AND rows_imported = 0
  AND (
    EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(raw_errors) AS e(msg)
      WHERE e.msg LIKE '%did not match any%'
    )
    -- connection test sent while setting up the Postmark webhook
    OR sender_email LIKE 'Diagnostic test <%'
  );
