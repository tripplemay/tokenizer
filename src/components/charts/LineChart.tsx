"use client";

import React from "react";
import { SafeApexChart } from "./SafeApexChart";

const LineChart = (props: { chartData: unknown; chartOptions?: Record<string, unknown>; ready?: boolean }) => {
  const { chartData, chartOptions, ready = true } = props;
  return <SafeApexChart type="line" chartData={chartData} chartOptions={chartOptions} ready={ready} />;
};

export default LineChart;
