package com.omppulse.app;

import android.os.Bundle;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;

import androidx.annotation.NonNull;

import com.getcapacitor.BridgeFragment;
import com.getcapacitor.CapacitorWebView;

/** The WebView and bridge of a {@link ShellPage} beside the first one of its window. */
public final class PageFragment extends BridgeFragment {
    /** Null in one that Android brought back; the window removes it before it gets a view. */
    String appUrl;

    @Override
    public View onCreateView(@NonNull LayoutInflater inflater, ViewGroup container, Bundle savedInstanceState) {
        FrameLayout root = new FrameLayout(requireContext());
        CapacitorWebView view = new CapacitorWebView(requireContext(), null);
        view.setId(com.getcapacitor.android.R.id.webview);
        root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        return root;
    }

    @Override
    public void onViewCreated(@NonNull View view, Bundle savedInstanceState) {
        super.onViewCreated(view, savedInstanceState);
        ((OmpShellActivity) requireActivity()).adopt(this);
    }
}
