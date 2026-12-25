import { packageName as alerts } from '@vitals/alerts';
import { packageName as db } from '@vitals/db';
import { packageName as probe } from '@vitals/probe';

// Placeholder: the scheduler and probe workers start here from M4 on.
console.log(`worker linked to ${[probe, alerts, db].join(', ')}`);
