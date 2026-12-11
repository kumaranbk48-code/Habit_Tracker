import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, PieChart, Pie, Cell, Legend } from 'recharts';

export default function ReportsBreakdownCharts({
  variant = 'bar',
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

  return (
    <div className="h-60">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={habitStats} margin={{ top: 10, right: 10, left: -20, bottom: 20 }}>
          <XAxis
            dataKey="name"
            tick={{ fontSize: 11, fill: '#8899a8' }}
            angle={-15}
            textAnchor="end"
            stroke="#223242"
          />
          <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#8899a8' }} stroke="#223242" />
          <Tooltip
            contentStyle={{
              backgroundColor: '#0c131c',
              borderColor: 'rgba(255,255,255,0.1)',
              borderRadius: '12px',
              color: '#fff',
              fontSize: '12px',
            }}
          />
          <Bar dataKey="count" radius={[6, 6, 0, 0]} fill="#178274" />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
