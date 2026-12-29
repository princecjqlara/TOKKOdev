import {readFileSync} from 'node:fs';
const sql=name=>readFileSync(new URL('../../database/horizontal/terminal-'+name+'.sql',import.meta.url),'utf8');
export function terminalSql(node){
    if(!['primary','db2'].includes(node))throw Error('Unexpected node');
    const primary=node==='primary';
    return `SET LOCAL lock_timeout='1s';
    DO $$ BEGIN
        IF (SELECT max(version) FROM horizontal.routing_migrations) IS DISTINCT FROM '20261229_${primary?'010':'006'}'
          OR ${primary?"NOT EXISTS(SELECT FROM horizontal.online_control WHERE singleton AND NOT pending AND NOT enabled)":"NOT EXISTS(SELECT FROM tokko_store.identity WHERE node='db2' AND project='loqtapnuzakkpadpdpqn')"}
        THEN RAISE EXCEPTION 'Unexpected terminal cleanup baseline'; END IF;
    END $$;
    ${sql('owner')}
    ${primary?sql('coordinator'):`GRANT SELECT ON horizontal.retained_campaigns TO tokko_horizontal_link;
        GRANT SELECT,INSERT ON horizontal.terminal_batch TO tokko_horizontal_link;`}
    INSERT INTO horizontal.routing_migrations(version) VALUES('20261229_${primary?'011':'007'}');`;
}
