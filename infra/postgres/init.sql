-- Each service owns its own database and credentials. No service can read another's tables.
CREATE USER identity_svc WITH PASSWORD 'identity_pw';
CREATE DATABASE identity OWNER identity_svc;
CREATE USER batch_svc WITH PASSWORD 'batch_pw';
CREATE DATABASE batch OWNER batch_svc;
CREATE USER workflow_svc WITH PASSWORD 'workflow_pw';
CREATE DATABASE workflow OWNER workflow_svc;
CREATE USER certificate_svc WITH PASSWORD 'certificate_pw';
CREATE DATABASE certificate OWNER certificate_svc;
CREATE USER notification_svc WITH PASSWORD 'notification_pw';
CREATE DATABASE notification OWNER notification_svc;
CREATE USER verification_svc WITH PASSWORD 'verification_pw';
CREATE DATABASE verification OWNER verification_svc;
CREATE USER activity_svc WITH PASSWORD 'activity_pw';
CREATE DATABASE activity OWNER activity_svc;
REVOKE CONNECT ON DATABASE identity, batch, workflow, certificate, notification, verification, activity FROM PUBLIC;
