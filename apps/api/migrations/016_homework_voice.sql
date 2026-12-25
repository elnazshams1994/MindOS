-- Voice explanation on homework: the therapist can attach a short audio recording next to the written instructions.
-- (015 is used by the reception cash desk branch.)
-- Audio is accepted only from the therapist and only on homework (a patient's audio could not go through the crisis rules).
alter table attachments drop constraint attachments_mime_type_check;
alter table attachments add constraint attachments_mime_type_check check (
  mime_type in ('application/pdf','image/png','image/jpeg','image/webp','text/plain; charset=utf-8')
  or (mime_type in ('audio/webm','audio/ogg','audio/mp4') and homework_id is not null and uploader_role = 'therapist'));
