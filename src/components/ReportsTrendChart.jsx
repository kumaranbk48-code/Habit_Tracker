import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';

export default function ReportsTrendChart({ trendData = [] }) {
  return (
    <div className="flex-1 w-full h-44 sm:h-52">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={trendData} margin={{ top: 10, right: 10, left: -25, bottom: 0 }}>
          <defs>
            <linearGradient id="curveGradient" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor="#178274" stopOpacity={0.45} />
              <stop offset="95%" stopColor="#178274" stopOpacity={0.0} />
            </linearGradient>
          </defs>
          <XAxis
            dataKey="name"
            stroke="#485968"
            tick={{ fill: '#8899a8', fontSize: 11, fontWeight: 500 }}
            axisLine={false}
            tickLine={false}
          />
          <YAxis
            stroke="#485968"
            tick={{ fill: '#8899a8', fontSize: 10 }}
            axisLine={false}
            tickLine={false}
            domain={[0, 100]}
          />
          <Tooltip
            content={({ active, payload }) => {
              if (active && payload && payload.length) {
                const item = payload[0].payload;
                return (
                  <div className="bg-[#0c131c] border border-white/10 rounded-xl p-2.5 text-xs text-white shadow-xl">
                    <p className="font-bold text-teal-300">{item.label || item.name}</p>
                    <p className="text-slate-300 mt-1">Rate: <span className="font-semibold">{item.rate}%</span></p>
                    {item.completed !== undefined && (
                      <p className="text-slate-400 text-[11px]">{item.completed} completed</p>
                    )}
                  </div>
                );
              }
              return null;
            }}
          />
          <Area
            type="monotone"
            dataKey="rate"
            stroke="#2dd4bf"
            strokeWidth={2.5}
            fillOpacity={1}
            fill="url(#curveGradient)"
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
