import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, PieChart, Pie, Cell, Legend } from 'recharts';

export default function ReportsBreakdownCharts({
  variant = 'bar',
  habitBreakdown = null,
  habitStats = [],
  pieData = [],
  pieColors = ['#178274', '#1f2c39'],
}) {
  if (variant === 'pie') {
    return (
      <div className="h-60">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie
              data={pieData}
              cx="50%"
              cy="50%"
              innerRadius={55}
              outerRadius={85}
              paddingAngle={3}
              dataKey="value"
            >
              {pieData.map((_, i) => (
                <Cell key={i} fill={pieColors[i % pieColors.length]} />
              ))}
            </Pie>
            <Legend
              verticalAlign="bottom"
              wrapperStyle={{ fontSize: '12px', color: '#8899a8' }}
            />
            <Tooltip
              contentStyle={{
                backgroundColor: '#0c131c',
                borderColor: 'rgba(255,255,255,0.1)',
                borderRadius: '12px',
                color: '#fff',
                fontSize: '12px',
              }}
            />
          </PieChart>
        </ResponsiveContainer>
      </div>
    );
  }

  const rawBreakdown = Array.isArray(habitBreakdown) ? habitBreakdown : habitStats;
  const barData = [...(rawBreakdown || [])]
    .filter((h) => (Number(h?.count) || 0) > 0)
    .sort((a, b) => (Number(b?.count) || 0) - (Number(a?.count) || 0));
  const chartHeight = Math.max(240, barData.length * 40 + 24);

  return (
    <div style={{ height: `${chartHeight}px` }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={barData} layout="vertical" margin={{ top: 8, right: 16, left: 4, bottom: 8 }}>
          <XAxis
            type="number"
            dataKey="count"
            allowDecimals={false}
            tick={{ fontSize: 11, fill: '#8899a8' }}
            stroke="#223242"
          />
          <YAxis
            type="category"
            dataKey="name"
            width={110}
            interval={0}
            tick={{ fontSize: 11, fill: '#8899a8' }}
            stroke="#223242"
          />
          <Tooltip
            contentStyle={{
              backgroundColor: '#0c131c',
              borderColor: 'rgba(255,255,255,0.1)',
              borderRadius: '12px',
              color: '#fff',
              fontSize: '12px',
            }}
          />
          <Bar dataKey="count" radius={[0, 6, 6, 0]} fill="#178274" />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
