class Sess{
    
    fields = ['sess_id', 'sess_time_begin', 'sess_time_last', 'sess_pub_addr', 'sess_emp_fid', 'sess_mb_uid'];

    getTableName(game){
        return "tbl_"+game+"_session"
    }

    async getById(game, session){
        
        let conn = await gDbAsynPool.getConnection(async conn => conn);

        let table = this.getTableName(game);
        let tbColum = this.fields.join(', ');

        let sql = ` SELECT ${tbColum} FROM ${table} WHERE sess_id = '${session}' `;
        
        try{
            let [data, ] = await conn.execute(sql);
            await conn.unprepare(sql);
            if(data && data[0])
                return data[0];
            return null;
        } finally {
            try { await conn.release(); } catch (e) {}
        }
    }

    async getByIds(game, ids){
        if(!ids || ids.length < 1)
            return null;

        let table = this.getTableName(game);

        let strIds = ids.join("','");
        let tbColum = this.fields.join(', ');
        let conn = await gDbAsynPool.getConnection(async conn => conn);

        let sql = `SELECT ${tbColum} FROM ${table} WHERE sess_id IN ( '${strIds}' ) `;
        try{
            let [data, ] = await conn.execute(sql);
            await conn.unprepare(sql);
            return data;
        } finally {
            try { await conn.release(); } catch (e) {}
        }
    }


}

module.exports = new Sess();